<?php

namespace Modules\VuscgCustom\Console;

use App\Models\Award;
use App\Models\Typerating;
use App\Models\User;
use App\Models\UserAward;
use Closure;
use DomainException;
use Illuminate\Console\Command;
use Illuminate\Database\Eloquent\Relations\MorphToMany;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;
use Modules\VuscgCustom\Services\NativeSyncDatabase;
use Modules\VuscgCustom\Services\QualificationNativePlan as Plan;
use Modules\VuscgCustom\Services\TraineeRatingPlan;
use ReflectionMethod;
use Throwable;

final class SyncQualifications extends Command
{
    protected $signature = 'vuscg:sync-qualifications
        {--event= : Process only this qualification event ID}
        {--preview-vip : Review current VIP award alignment without writing anything}
        {--after-user= : Continue a VIP preview after this native user ID}';
    protected $description = 'Deliver audited vUSCG qualification changes to verified native associations';

    public function handle(): int
    {
        $settings = config('vuscg_qualifications', []);
        $eventId = $this->option('event');
        $after = $this->option('after-user');
        if ($this->option('preview-vip')) {
            if ($eventId !== null || ($after !== null && !preg_match('/\A[1-9][0-9]{0,19}\z/', $after))) {
                $this->error('Preview VIP without --event. Use a positive native user ID for --after-user.');
                return self::FAILURE;
            }

            return NativeSyncDatabase::run(fn () => $this->previewVip($settings, $after));
        }
        if ($after !== null) {
            $this->error('Use --after-user with --preview-vip.');
            return self::FAILURE;
        }

        $qualifications = ($settings['enabled'] ?? false) === true;
        $trainees = TraineeRatingPlan::enabled($settings);
        if (!$qualifications && !$trainees) {
            $this->line('Native qualification synchronization is disabled.');
            return self::SUCCESS;
        }

        if ($eventId !== null && !preg_match('/\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z/', $eventId)) {
            $this->error('Use a qualification event UUID.');
            return self::FAILURE;
        }
        return NativeSyncDatabase::run(fn () => $this->sync($settings, $qualifications, $trainees, $eventId));
    }

    private function previewVip(array $settings, ?string $after): int
    {
        // The preview can run while delivery is disabled. A MySQL read-only transaction also
        // prevents accidental writes and keeps the ledger, queue and native rows in one snapshot.
        DB::statement('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        return DB::transaction(function () use ($settings, $after): int {
            try {
                $award = $this->verifiedAward(Plan::awardMapping('vip', $settings), false);
            } catch (DomainException $error) {
                $this->error('VIP award preview unavailable: '.$error->getMessage());
                return self::FAILURE;
            }

            $pilots = User::query()->select('id', 'pilot_id');
            if ($pilots->getModel()->getConnection() !== DB::connection()) {
                $this->error('VIP award preview requires the native user model on the verified writer connection.');
                return self::FAILURE;
            }
            $scopes = DB::table('vuscg_training_qualification_status as s')
                ->leftJoin('vuscg_training_qualification_events as e', function ($join): void {
                    $join->on('e.event_id', '=', 's.last_event_id')->on('e.user_id', '=', 's.user_id')
                        ->on('e.qualification_id', '=', 's.qualification_id')->on('e.program_id', '=', 's.program_id');
                })
                ->leftJoinSub($pilots->toBase(), 'u', 'u.id', '=', 's.user_id')
                ->leftJoin('vuscg_training_qualification_sync as q', function ($join): void {
                    $join->on('q.event_id', '=', 'e.event_id')->where('q.target', 'award');
                })
                ->where('s.qualification_id', 'vip')->where('s.program_id', '')
                ->when($after, fn ($query) => $query->where('s.user_id', '>', $after))
                ->select('s.*', 'e.event_id', 'e.action', 'e.candidate_id', 'e.public_pilot_id', 'e.reviewer_role',
                    'e.reviewer_discord_id', 'u.pilot_id as native_pilot_id', 'q.state as job_state')
                ->selectRaw('e.effective_date <= UTC_DATE() AS effective')
                ->selectRaw("EXISTS (SELECT 1 FROM vuscg_training_qualification_status AS extra
                    WHERE extra.user_id = s.user_id AND extra.qualification_id = s.qualification_id
                    AND extra.program_id <> '') AS extra_scope")
                ->orderBy('s.user_id')->limit(51)->get();

            $page = $scopes->take(50);
            $markers = $page->mapWithKeys(fn ($scope) => [$scope->user_id => Plan::marker($scope, 'award')]);
            $owned = DB::table('user_awards')->whereIn('vuscg_qualification_owner', $markers->values())
                ->get(['user_id', 'award_id', 'vuscg_qualification_owner'])->keyBy('vuscg_qualification_owner');
            $present = DB::table('user_awards')->where('award_id', $award->id)->whereIn('user_id', $page->pluck('user_id'))
                ->distinct()->pluck('user_id')->flip();
            $rows = [];
            foreach ($page as $scope) {
                $owner = $owned->get($markers->get($scope->user_id));
                $ownsAward = $owner && (string) $owner->user_id === (string) $scope->user_id
                    && (string) $owner->award_id === (string) $award->id;
                $native = match (true) {
                    (bool) $ownsAward => 'Managed',
                    (bool) $owner => 'Ownership marker attached elsewhere',
                    $present->has($scope->user_id) => 'Existing association',
                    default => 'Absent',
                };
                $rows[] = [
                    $scope->user_id, $scope->last_event_id ?? 'None', $scope->action ?? 'Unknown',
                    $native, $scope->job_state ?? 'None', $this->vipPreviewAction($scope, $native, $settings),
                ];
            }
            $this->line('Read-only preview for award 21 (VIP Rated). Review differences before any separate reconciliation.');
            $this->table(['Native user', 'Current event', 'Decision', 'Native award', 'Award job', 'Review'], $rows);
            if ($scopes->count() > $page->count()) {
                $this->line('Next page: --preview-vip --after-user='.$page->last()->user_id);
            }
            return self::SUCCESS;
        });
    }

    private function vipPreviewAction(object $scope, string $native, array $settings): string
    {
        if (!$scope->event_id || (bool) $scope->extra_scope || $scope->native_pilot_id === null
            || (string) $scope->public_pilot_id !== (string) $scope->native_pilot_id
            || !in_array($scope->action, ['grant', 'revoke'], true)
            || (string) $scope->active !== ($scope->action === 'grant' ? '1' : '0')) {
            return 'Review ledger or native identity mismatch';
        }
        if ($scope->candidate_id !== null) {
            return 'Historical import only';
        }
        if ((string) $scope->effective !== '1') {
            return 'Not yet effective UTC';
        }
        // Evaluate the decision independently of the paused delivery setting.
        $settings['vip_award_enabled'] = true;
        try {
            Plan::target($scope, 'award', $settings);
        } catch (DomainException $error) {
            return 'Review qualification event authority';
        }
        if ($native === 'Ownership marker attached elsewhere') {
            return 'Review ownership mapping';
        }
        if ($native === 'Existing association') {
            return 'Preserve existing native award';
        }
        $grant = $scope->action === 'grant';
        if ($grant === ($native === 'Managed')) {
            return 'In sync';
        }
        return match ($scope->job_state) {
            'pending', 'retry' => 'Review queued delivery',
            'complete' => 'Review completed delivery and current award',
            default => $grant ? 'Needs review to queue grant' : 'Needs review to queue removal',
        };
    }

    private function sync(array $settings, bool $qualifications, bool $trainees, ?string $eventId): int
    {
        if (!$this->hasTrainingIntegrity()) {
            $this->error('Native training synchronization requires strict SQL mode and foreign keys, plus the guarded schema on MySQL 5.7.44.');
            return self::FAILURE;
        }
        $jobs = !$qualifications ? [] : DB::table('vuscg_training_qualification_sync')->whereIn('state', ['pending', 'retry'])
            ->whereIn('target', ['award', 'ip_role', 'type_rating'])
            ->when(($settings['vip_award_enabled'] ?? false) !== true, fn ($query) => $query->whereNotExists(
                fn ($event) => $event->selectRaw('1')->from('vuscg_training_qualification_events as e')
                    ->whereColumn('e.event_id', 'vuscg_training_qualification_sync.event_id')->where('e.qualification_id', 'vip')
            ))
            ->when($eventId, fn ($query) => $query->where('event_id', $eventId))
            ->where('next_attempt_at', '<=', DB::raw('UTC_TIMESTAMP()'))
            ->orderBy('next_attempt_at')->orderBy('event_id')->orderBy('target')->limit(50)->get();
        foreach ($jobs as $job) {
            $nativeId = null;
            try {
                $roleCache = DB::transaction(function () use ($job, $settings, &$nativeId): ?array {
                    $queue = $this->queue($job)->lockForUpdate()->first();
                    if (!$this->due($queue)) {
                        return null;
                    }
                    $event = DB::table('vuscg_training_qualification_events')->where('event_id', $job->event_id)->first();
                    if ($event->candidate_id !== null) {
                        $this->record($queue, 'historical_audit_only', null, false);
                        return null;
                    }
                    $mapping = $event->qualification_id === 'vip' ? null : Plan::target($event, $job->target, $settings);
                    $nativeId = $mapping['id'] ?? null;
                    $user = User::query()->whereKey($event->user_id)->lockForUpdate()->first();
                    if (!$user || $user->getConnection() !== DB::connection() || (string) $user->pilot_id !== (string) $event->public_pilot_id) {
                        throw new DomainException('pilot_mapping_changed');
                    }
                    $scopes = DB::table('vuscg_training_qualification_status as s')
                        ->leftJoin('vuscg_training_qualification_events as e', function ($join): void {
                            $join->on('e.event_id', '=', 's.last_event_id')->on('e.user_id', '=', 's.user_id')
                                ->on('e.program_id', '=', 's.program_id')->on('e.qualification_id', '=', 's.qualification_id');
                        })
                        ->where('s.user_id', $event->user_id)->where('s.qualification_id', $event->qualification_id)
                        ->select('s.*', 'e.candidate_id', 'e.action', 'e.public_pilot_id')
                        ->selectRaw('e.effective_date <= UTC_DATE() AS effective')->sharedLock()->get();
                    $scope = $scopes->firstWhere('program_id', $event->program_id);
                    if (!$scope || $scope->last_event_id !== $event->event_id) {
                        $this->record($queue, 'superseded', $nativeId, false);
                        return null;
                    }
                    if ($event->qualification_id === 'vip' && ($scope->program_id !== '' || $scopes->count() !== 1)) {
                        throw new DomainException('invalid_vip_award_target');
                    }
                    foreach ($scopes as $current) {
                        if ((string) $current->public_pilot_id !== (string) $user->pilot_id
                            || !in_array($current->action, ['grant', 'revoke'], true)
                            || (string) $current->active !== ($current->action === 'grant' ? '1' : '0')) {
                            throw new DomainException('qualification_state_mismatch');
                        }
                        if ((string) $current->effective !== '1') {
                            throw new DomainException('qualification_not_effective');
                        }
                    }
                    $mapping ??= Plan::target($event, $job->target, $settings);
                    $nativeId = $mapping['id'] ?? null;
                    $desired = $scopes->contains(fn ($current) => $current->action === 'grant' && $current->candidate_id === null);
                    $marker = Plan::marker($event, $job->target);
                    if ($job->target === 'type_rating') {
                        $desired = (bool) $scope->active;
                        if ($desired && !DB::table('vuscg_training_qualification_sync')->where([
                            'event_id' => $job->event_id, 'target' => 'award', 'state' => 'complete',
                        ])->exists()) {
                            throw new DomainException('awaiting_native_award');
                        }
                        [$result, $nativeId] = $this->syncRating($user, $mapping, $marker, $desired, $settings, $event->program_id);
                    } elseif ($job->target === 'award') {
                        $result = $this->syncAward($user, $mapping, $marker, $desired);
                    } else {
                        $invalidateCache = $this->roleCacheInvalidator($user);
                        $result = $this->syncRole($user, $mapping, $marker, $desired);
                        // Leave the job due until cache invalidation succeeds after the native commit.
                        $this->appendAttempt($queue, $result, $nativeId);
                        return [$invalidateCache, $result];
                    }
                    $this->record($queue, $result, $nativeId, false);
                    return null;
                });
                if ($roleCache !== null) {
                    [$invalidateCache, $result] = $roleCache;
                    $invalidateCache();
                    DB::transaction(function () use ($job, $result, $nativeId): void {
                        $queue = $this->queue($job)->lockForUpdate()->first();
                        if ($this->due($queue)) {
                            $this->record($queue, $result, $nativeId, false);
                        }
                    });
                }
            } catch (Throwable $error) {
                $code = $error instanceof DomainException && preg_match('/\A[a-z_]{1,60}\z/', $error->getMessage())
                    ? $error->getMessage() : 'native_database_or_model_error';
                DB::transaction(function () use ($job, $code, $nativeId): void {
                    $queue = $this->queue($job)->lockForUpdate()->first();
                    if ($this->due($queue)) {
                        $this->record($queue, $code, $nativeId, true);
                    }
                });
                $this->warn('A qualification sync will retry: '.$code);
            }
        }

        if ($trainees) {
            $this->syncTraineeJobs($settings, $eventId);
        }

        return self::SUCCESS;
    }

    private function hasTrainingIntegrity(): bool
    {
        $session = DB::connection()->selectOne(
            "SELECT VERSION() AS version, @@SESSION.foreign_key_checks AS fk_checks,
                FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR
                FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode) AS strict_mode", [], false
        );
        if (!(bool) $session->fk_checks || !(bool) $session->strict_mode) {
            return false;
        }
        if (strpos($session->version, '5.7.') !== 0) {
            return true;
        }
        if (preg_match('/^5[.]7[.]44(?:-|$)/', $session->version) !== 1) {
            return false;
        }
        try {
            $events = 'SHOW CREATE TABLE vuscg_training_qualification_events';
            return $this->hasGuards('SHOW CREATE TABLE vuscg_training_records', [
                'fk_training_source_guard' => 'source_guard', 'fk_training_void_guard' => 'void_audit_guard',
            ]) && $this->hasGuards($events, ['fk_training_revoke_guard' => 'revoke_reason_guard'])
                && ($this->hasGuards($events, ['fk_training_actor_guard_vip' => 'actor_guard_vip'])
                    || $this->hasGuards($events, ['fk_training_actor_guard' => 'actor_guard']));
        } catch (QueryException $error) {
            if ((int) ($error->errorInfo[1] ?? 0) !== 1146) {
                throw $error;
            }
            return false;
        }
    }

    private function hasGuards(string $statement, array $guards): bool
    {
        $row = DB::connection()->selectOne($statement, [], false);
        $definition = str_replace('`', '', $row->{'Create Table'});
        foreach ($guards as $name => $column) {
            if (!str_contains($definition,
                "CONSTRAINT $name FOREIGN KEY ($column) REFERENCES vuscg_training_integrity_guard (allowed)")) {
                return false;
            }
        }
        return true;
    }

    private function queue(object $job)
    {
        return DB::table('vuscg_training_qualification_sync')
            ->where('event_id', $job->event_id)->where('target', $job->target);
    }

    private function due(?object $job): bool
    {
        return $job && $job->state !== 'complete' && $job->next_attempt_at <= gmdate('Y-m-d H:i:s');
    }

    private function record(object $job, string $result, ?string $nativeId, bool $retry): void
    {
        $this->queue($job)->update([
            'state' => $retry ? 'retry' : 'complete',
            'attempts' => DB::raw('attempts + 1'),
            'next_attempt_at' => $retry ? DB::raw('DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)') : DB::raw('UTC_TIMESTAMP()'),
        ]);
        $this->appendAttempt($job, $result, $nativeId);
    }

    private function appendAttempt(object $job, string $result, ?string $nativeId): void
    {
        DB::table('vuscg_training_qualification_sync_attempts')->insert([
            'event_id' => $job->event_id, 'target' => $job->target, 'native_id' => $nativeId,
            'result' => $result, 'created_at' => DB::raw('UTC_TIMESTAMP(6)'),
        ]);
    }

    private function verifiedAward(array $mapping, bool $lock): Award
    {
        $award = Award::query()->whereKey($mapping['id'])->when($lock, fn ($query) => $query->sharedLock())->first();
        if (!$award || $award->name !== $mapping['name'] || $award->getConnection() !== DB::connection()
            || (new UserAward())->getTable() !== 'user_awards' || (new UserAward())->getConnection() !== DB::connection()) {
            throw new DomainException('award_mapping_mismatch');
        }
        return $award;
    }

    private function syncAward(User $user, array $mapping, string $marker, bool $active): string
    {
        $award = $this->verifiedAward($mapping, true);
        $identity = ['user_id' => $user->id, 'award_id' => $award->id];

        return $this->syncAssociation('user_awards', $identity, $marker, $active, function () use ($identity, $marker): void {
            // UserAward dispatches the installation's normal model events, including AwardAwarded where declared.
            $award = new UserAward();
            $modelConnection = $award->getConnectionName();
            if (!$award->forceFill($identity + ['vuscg_qualification_owner' => $marker])->save()) {
                throw new DomainException('award_model_refused_save');
            }
            // Deferred native listeners must be able to restore the model after the scoped writer closes.
            $award->setConnection($modelConnection);
        });
    }

    private function roleCacheInvalidator(User $user): Closure
    {
        foreach (['flushLaratrustCache', 'flushCache'] as $name) {
            if (!method_exists($user, $name)) {
                continue;
            }
            $method = new ReflectionMethod($user, $name);
            if ($method->isPublic() && !$method->isStatic() && $method->getNumberOfRequiredParameters() === 0) {
                return Closure::fromCallable([$user, $name]);
            }
        }
        throw new DomainException('unsupported_role_relation');
    }

    private function syncRole(User $user, array $mapping, string $marker, bool $active): string
    {
        $roles = $user->roles();
        if (config('laratrust.teams.enabled', false) || !$roles instanceof MorphToMany || $roles->getTable() !== 'role_user'
            || $roles->getRelated()->getTable() !== 'roles' || $roles->getRelated()->getConnection() !== DB::connection()
            || $roles->getForeignPivotKeyName() !== 'user_id' || $roles->getRelatedPivotKeyName() !== 'role_id') {
            throw new DomainException('unsupported_role_relation');
        }
        $role = $roles->getRelated()->newQuery()->whereKey($mapping['id'])->sharedLock()->first();
        if (!$role || $role->name !== $mapping['name']) {
            throw new DomainException('role_mapping_mismatch');
        }
        $identity = ['user_id' => $user->id, 'role_id' => $role->id, $roles->getMorphType() => $roles->getMorphClass()];

        return $this->syncAssociation('role_user', $identity, $marker, $active,
            fn () => $roles->attach($role->id, ['vuscg_qualification_owner' => $marker]));
    }

    private function findRating(string $column, string $code): Typerating
    {
        $rows = Typerating::query()->where($column, $code)->sharedLock()->get()
            ->filter(fn ($row) => $row->getAttribute($column) === $code);
        if ($rows->count() !== 1) {
            throw new DomainException('rating_code_missing_or_ambiguous');
        }
        return $rows->first();
    }

    private function ratingRelation(User $user, array $settings): array
    {
        $column = $settings['rating_code_column'] ?? null;
        $relation = $user->typeratings();
        if (!in_array($column, ['code', 'name', 'type'], true) || $relation->getTable() !== 'typerating_user' ||
            $relation->getForeignPivotKeyName() !== 'user_id' || $relation->getRelatedPivotKeyName() !== 'typerating_id' ||
            $relation->getRelated()->getConnection() !== DB::connection()) {
            throw new DomainException('rating_schema_not_verified');
        }
        return [$relation, $column];
    }

    private function syncRating(User $user, array $mapping, string $marker, bool $active, array $settings, string $program): array
    {
        [$relation, $column] = $this->ratingRelation($user, $settings);
        $rating = $this->findRating($column, $mapping['qualified']);
        if ($active && !$rating->active) {
            throw new DomainException('qualified_rating_disabled');
        }
        $identity = ['user_id' => $user->id, 'typerating_id' => $rating->id];
        $result = $this->syncAssociation('typerating_user', $identity, $marker, $active,
            fn () => $relation->attach($rating->id, ['vuscg_qualification_owner' => $marker]));
        if ($active && !DB::table('typerating_user')->where($identity)->exists()) {
            throw new DomainException('qualified_rating_not_persisted');
        }
        if ($active && $mapping['trainee']) {
            $trainee = $this->findRating($column, $mapping['trainee']);
            if ($trainee->id === $rating->id) {
                throw new DomainException('trainee_rating_equals_qualified');
            }
            $traineePivot = DB::table('typerating_user')->where(['user_id' => $user->id, 'typerating_id' => $trainee->id]);
            $owned = TraineeRatingPlan::marker($user->id, $program);
            if ((clone $traineePivot)->where('vuscg_qualification_owner', $owned)->delete()) {
                $result .= ':trainee_removed:'.$trainee->id;
            } elseif ($traineePivot->exists()) {
                $result .= ':trainee_preserved:'.$trainee->id;
            }
        }

        return [$result, (string) $rating->id];
    }

    private function traineeQueue(string $id)
    {
        return DB::table('vuscg_training_instruction_delivery')->where(['event_id' => $id, 'target' => 'trainee_rating']);
    }

    private function traineeDue(?object $job): bool
    {
        return $job && in_array($job->state, ['pending', 'retry'], true)
            && $job->next_attempt_at <= gmdate('Y-m-d H:i:s').'.999999';
    }

    private function recordTrainee(string $eventId, string $state, string $result, ?string $nativeId = null): void
    {
        $this->traineeQueue($eventId)->update([
            'state' => $state, 'result' => $result,
            'next_attempt_at' => DB::raw('DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 15 MINUTE)'),
        ]);
        DB::table('vuscg_training_instruction_attempts')->insert([
            'event_id' => $eventId, 'target' => 'trainee_rating', 'native_id' => $nativeId,
            'result' => $result, 'created_at' => DB::raw('UTC_TIMESTAMP(6)'),
        ]);
    }

    private function syncTraineeJobs(array $settings, ?string $id): void
    {
        $ids = DB::table('vuscg_training_instruction_delivery')->where('target', 'trainee_rating')
            ->whereIn('state', ['pending', 'retry'])->where('next_attempt_at', '<=', DB::raw('UTC_TIMESTAMP(6)'))
            ->when($id, fn ($query) => $query->where('event_id', $id))
            ->orderBy('next_attempt_at')->limit(50)->pluck('event_id');
        foreach ($ids as $eventId) {
            try {
                DB::transaction(function () use ($eventId, $settings): void {
                    if (!$this->traineeDue($this->traineeQueue($eventId)->lockForUpdate()->first())) {
                        return;
                    }
                    $this->applyTraineeRating($eventId, $settings);
                });
            } catch (Throwable $error) {
                $code = $error instanceof DomainException && preg_match('/\A[a-z_]{1,60}\z/', $error->getMessage())
                    ? $error->getMessage() : 'native_database_or_model_error';
                DB::transaction(function () use ($eventId, $code): void {
                    if ($this->traineeDue($this->traineeQueue($eventId)->lockForUpdate()->first())) {
                        $this->recordTrainee($eventId, 'retry', $code);
                    }
                });
                $this->warn('A trainee rating will retry: '.$code);
            }
        }
    }

    private function applyTraineeRating(string $eventId, array $settings): void
    {
        $event = DB::table('vuscg_training_instruction_events')->where('event_id', $eventId)->first();
        if (!in_array($event->kind, ['start', 'resume'], true)) {
            $this->recordTrainee($eventId, 'superseded', 'invalid_enrollment_event');
            return;
        }
        $mapping = TraineeRatingPlan::mapping($event->program_id);
        // The enrollment and MR writers take this same user row before changing current state.
        $user = User::query()->whereKey($event->user_id)->lockForUpdate()->first();
        if (!$user || $user->getConnection() !== DB::connection() || (string) $user->pilot_id !== (string) $event->public_pilot_id) {
            throw new DomainException('pilot_mapping_changed');
        }
        $enrollment = DB::table('vuscg_training_enrollments as e')
            ->join('vuscg_training_programs as p', 'p.program_id', '=', 'e.program_id')
            ->where('e.user_id', $event->user_id)->where('e.program_id', $event->program_id)
            ->where('e.updated_at', '<=', $event->created_at)
            ->select('e.active', 'p.enabled')->sharedLock()->first();
        $latest = DB::table('vuscg_training_instruction_events')->where([
                'user_id' => $event->user_id, 'program_id' => $event->program_id,
            ])->whereIn('kind', ['start', 'resume', 'pause'])->orderByDesc('event_seq')->sharedLock()->value('event_id');
        $missionRated = DB::table('vuscg_training_qualification_status')->where([
            'user_id' => $event->user_id, 'program_id' => $event->program_id, 'qualification_id' => 'mr', 'active' => true,
        ])->sharedLock()->first();
        $newerGrant = DB::table('vuscg_training_qualification_events')->where([
            'user_id' => $event->user_id, 'program_id' => $event->program_id, 'qualification_id' => 'mr', 'action' => 'grant',
        ])->where('created_at', '>=', $event->created_at)->sharedLock()->first() !== null;
        $hold = TraineeRatingPlan::hold(
            (bool) ($enrollment->active ?? false) && (bool) ($enrollment->enabled ?? false),
            $latest === $eventId, $missionRated !== null || $newerGrant,
        );
        if ($hold !== null) {
            $this->recordTrainee($eventId, 'superseded', $hold);
            return;
        }

        $links = DB::table('discord_links')->where('pilot_id', $event->public_pilot_id)->sharedLock()->pluck('discord_id');
        if ($links->count() !== 1 || (string) $links->first() !== (string) $event->trainee_discord_id ||
            DB::table('discord_links')->where('discord_id', $event->trainee_discord_id)
                ->where('pilot_id', '<>', $event->public_pilot_id)->sharedLock()->first()) {
            throw new DomainException('discord_link_changed');
        }

        [$relation, $column] = $this->ratingRelation($user, $settings);
        $qualified = $this->findRating($column, $mapping['qualified']);
        if (DB::table('typerating_user')->where([
            'user_id' => $user->id, 'typerating_id' => $qualified->id,
        ])->lockForUpdate()->first()) {
            $this->recordTrainee($eventId, 'superseded', 'native_already_qualified', (string) $qualified->id);
            return;
        }
        $rating = $this->findRating($column, $mapping['trainee']);
        if (!$rating->active) {
            throw new DomainException('trainee_rating_inactive');
        }
        $identity = ['user_id' => $user->id, 'typerating_id' => $rating->id];
        $marker = TraineeRatingPlan::marker($user->id, $event->program_id);
        $result = $this->syncAssociation('typerating_user', $identity, $marker, true,
            fn () => $relation->attach($rating->id, ['vuscg_qualification_owner' => $marker]));
        if (!DB::table('typerating_user')->where($identity)->exists()) {
            throw new DomainException('trainee_rating_not_persisted');
        }
        $this->recordTrainee($eventId, 'complete', $result, (string) $rating->id);
    }

    private function syncAssociation(string $table, array $identity, string $marker, bool $active, callable $insert): string
    {
        $existing = DB::table($table)->where($identity)->lockForUpdate()->get();
        $ownedRow = DB::table($table)->where('vuscg_qualification_owner', $marker)->lockForUpdate()->first();
        $owned = $existing->contains(fn ($row) => $row->vuscg_qualification_owner === $marker);
        if ($ownedRow && !$owned) {
            throw new DomainException('owned_association_mapping_changed');
        }
        $operation = Plan::operation($active, $existing->isNotEmpty(), $owned);
        if ($operation === 'inserted') {
            $insert();
        } elseif ($operation === 'removed_managed') {
            DB::table($table)->where($identity)->where('vuscg_qualification_owner', $marker)->delete();
        }
        return $operation;
    }
}
