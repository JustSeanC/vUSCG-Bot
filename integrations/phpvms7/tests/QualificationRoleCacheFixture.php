<?php

// Run the real worker and Eloquent morph relation against a disposable MySQL writer.
namespace Illuminate\Console {
    abstract class Command
    {
        public const SUCCESS = 0, FAILURE = 1;
        public array $options = [];
        public array $tables = [];
        public function option(string $name): string|bool|null { return $this->options[$name] ?? null; }
        public function table(array $headers, iterable $rows): void
        {
            $this->tables[] = [$headers, is_array($rows) ? $rows : iterator_to_array($rows)];
        }
        public function line(string $message): void {}
        public function warn(string $message): void {}
        public function error(string $message): void { throw new \RuntimeException($message); }
    }
}

namespace {
    require getenv('ROLE_CACHE_FIXTURE_AUTOLOAD');
}

namespace App\Models {
    use Illuminate\Database\Eloquent\Model;

    class User extends Model
    {
        use \Illuminate\Database\Eloquent\SoftDeletes;

        public static string $variant = User::class;
        public static array $flushes = [];
        public static bool $failFlush = false;
        protected $table = 'users';

        public static function query()
        {
            return (new self::$variant())->newQuery();
        }

        public function roles()
        {
            return $this->morphToMany(Role::class, 'user', 'role_user', 'user_id', 'role_id');
        }

        public function typeratings()
        {
            return $this->belongsToMany(Typerating::class, 'typerating_user', 'user_id', 'typerating_id');
        }

        public function getMorphClass()
        {
            return User::class;
        }

        protected function recordFlush(string $method): void
        {
            $observer = \Illuminate\Support\Facades\DB::connection('website');
            self::$flushes[] = [$method, $this->getConnection()->transactionLevel(),
                $observer->table('role_user')->where('user_id', $this->id)->count(),
                $observer->table('vuscg_training_qualification_sync')->where('target', 'ip_role')
                    ->where('state', '<>', 'complete')->count()];
            if (self::$failFlush) {
                throw new \RuntimeException('Fixture cache failure');
            }
        }
    }

    class Role extends Model {}
    class Award extends Model {}
    class UserAward extends Model
    {
        public static bool $interruptSave = false;
        public $timestamps = false;

        public function save(array $options = [])
        {
            $saved = parent::save($options);
            if (self::$interruptSave) throw new \RuntimeException('Fixture interruption after award insert');
            return $saved;
        }
    }
    class Typerating extends Model { protected $table = 'typeratings'; }
    class OlderCacheUser extends User
    {
        public function flushCache(): void { $this->recordFlush(__FUNCTION__); }
    }
    final class NewerCacheUser extends User
    {
        public function flushLaratrustCache(): void { $this->recordFlush(__FUNCTION__); }
    }
    final class BothCacheUser extends OlderCacheUser
    {
        public function flushLaratrustCache(): void { $this->recordFlush(__FUNCTION__); }
    }
    final class ProtectedCacheUser extends OlderCacheUser
    {
        protected function flushLaratrustCache(): void { throw new \LogicException('Protected method was selected'); }
    }
    final class RequiredArgumentCacheUser extends OlderCacheUser
    {
        public function flushLaratrustCache(string $team): void { throw new \LogicException('Required argument was ignored'); }
    }
    final class InvalidCacheUser extends User
    {
        private function flushLaratrustCache(): void {}
        public function flushCache(string $team): void {}
    }
}

namespace {
    use App\Models\{BothCacheUser, InvalidCacheUser, NewerCacheUser, OlderCacheUser, ProtectedCacheUser, RequiredArgumentCacheUser, User, UserAward};
    use Illuminate\Config\Repository;
    use Illuminate\Container\Container;
    use Illuminate\Database\Connectors\ConnectionFactory;
    use Illuminate\Database\DatabaseManager;
    use Illuminate\Database\Eloquent\Model;
    use Illuminate\Support\Facades\{DB, Facade};
    use Modules\VuscgCustom\Console\SyncQualifications;

    foreach (['Services/NativeSyncDatabase', 'Services/QualificationNativePlan', 'Services/TraineeRatingPlan',
        'Console/SyncQualifications'] as $file) {
        require __DIR__.'/../modules/VuscgCustom/'.$file.'.php';
    }

    $container = new Container();
    $container->instance('config', new Repository([
        'database' => ['default' => 'website', 'connections' => ['website' => [
            'driver' => 'mysql', 'host' => 'role-cache-mysql', 'database' => 'vuscg_role_cache_fixture',
            'username' => 'fixture', 'password' => 'local_fixture_only', 'strict' => false,
        ]]],
        'vuscg_qualifications' => ['enabled' => true, 'ip_enabled' => true, 'ip_role_id' => 91, 'ip_role_name' => 'Fixture IP'],
    ]));
    $db = new DatabaseManager($container, new ConnectionFactory($container));
    $container->instance('db', $db);
    Facade::setFacadeApplication($container);
    Model::setConnectionResolver($db);

    function config(string|array $key, mixed $default = null): mixed
    {
        global $container;
        $config = $container->make('config');
        return is_array($key) ? $config->set($key) : $config->get($key, $default);
    }

    function check(mixed $actual, mixed $expected, string $label): void
    {
        if ($actual !== $expected) {
            throw new RuntimeException($label.' expected '.json_encode($expected).', got '.json_encode($actual));
        }
    }

    $server = DB::selectOne('SELECT VERSION() AS version, DATABASE() AS name, @@GLOBAL.sql_mode AS mode');
    check($server->name, 'vuscg_role_cache_fixture', 'Disposable database');
    check(DB::table('information_schema.tables')->where('TABLE_SCHEMA', $server->name)->count(), 0, 'Fresh database');
    check($server->mode, '', 'Fixture starts with empty global modes');
    foreach ([
        'users (id INT PRIMARY KEY, pilot_id INT, deleted_at DATETIME NULL)',
        'roles (id INT PRIMARY KEY, name VARCHAR(80))',
        'awards (id INT PRIMARY KEY, name VARCHAR(80))',
        'user_awards (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT, award_id INT,
            vuscg_qualification_owner CHAR(64) NULL, UNIQUE(vuscg_qualification_owner), KEY (user_id, award_id))',
        'typeratings (id INT PRIMARY KEY, type VARCHAR(16), active TINYINT)',
        'typerating_user (user_id INT, typerating_id INT, vuscg_qualification_owner CHAR(64) NULL,
            PRIMARY KEY(user_id, typerating_id), UNIQUE(vuscg_qualification_owner))',
        'role_user (user_id INT, role_id INT, user_type VARCHAR(100), vuscg_qualification_owner CHAR(64) NULL,
            PRIMARY KEY(user_id, role_id, user_type), UNIQUE(vuscg_qualification_owner))',
        'vuscg_training_integrity_guard (allowed TINYINT PRIMARY KEY)',
        'vuscg_training_records (source_guard TINYINT, void_audit_guard TINYINT,
            CONSTRAINT fk_training_source_guard FOREIGN KEY (source_guard) REFERENCES vuscg_training_integrity_guard (allowed),
            CONSTRAINT fk_training_void_guard FOREIGN KEY (void_audit_guard) REFERENCES vuscg_training_integrity_guard (allowed))',
        'vuscg_training_qualification_events (event_id CHAR(36) PRIMARY KEY, user_id INT, public_pilot_id INT, candidate_id INT NULL,
            program_id VARCHAR(20), qualification_id VARCHAR(12), action VARCHAR(8), effective_date DATE,
            reviewer_role VARCHAR(32), reviewer_discord_id VARCHAR(20),
            revoke_reason_guard TINYINT, actor_guard_vip TINYINT,
            CONSTRAINT fk_training_revoke_guard FOREIGN KEY (revoke_reason_guard) REFERENCES vuscg_training_integrity_guard (allowed),
            CONSTRAINT fk_training_actor_guard_vip FOREIGN KEY (actor_guard_vip) REFERENCES vuscg_training_integrity_guard (allowed))',
        'vuscg_training_qualification_status (user_id INT, qualification_id VARCHAR(12), program_id VARCHAR(20),
            active TINYINT, last_event_id CHAR(36), PRIMARY KEY(user_id, qualification_id, program_id))',
        'vuscg_training_qualification_sync (event_id CHAR(36), target VARCHAR(16), state VARCHAR(12), attempts INT DEFAULT 0,
            next_attempt_at DATETIME, PRIMARY KEY(event_id, target))',
        'vuscg_training_qualification_sync_attempts (seq INT AUTO_INCREMENT PRIMARY KEY, event_id CHAR(36),
            target VARCHAR(16), native_id VARCHAR(20), result VARCHAR(80), created_at DATETIME(6))',
    ] as $table) DB::statement('CREATE TABLE '.$table.' ENGINE=InnoDB');

    DB::table('users')->insert(['id' => 4, 'pilot_id' => 2075]);
    DB::table('roles')->insert(['id' => 91, 'name' => 'Fixture IP']);
    $association = ['user_id' => 4, 'role_id' => 91, 'user_type' => User::class];
    $pivot = fn () => DB::table('role_user')->where($association);
    $queue = fn (string $event) => DB::table('vuscg_training_qualification_sync')->where(['event_id' => $event, 'target' => 'ip_role']);
    $attempt = fn (string $event) => DB::table('vuscg_training_qualification_sync_attempts')->where('event_id', $event)
        ->orderByDesc('seq')->value('result');
    $enqueue = static function (string $action, string $qualification = 'ip', string $program = '', ?string $target = 'ip_role',
        string $role = 'command_staff', int $user = 4, array $overrides = []): string {
        static $sequence = 0;
        $event = sprintf('00000000-0000-0000-0000-%012d', ++$sequence);
        $scope = ['user_id' => $user, 'qualification_id' => $qualification, 'program_id' => $program];
        DB::table('vuscg_training_qualification_events')->insert($scope + $overrides + [
            'event_id' => $event, 'public_pilot_id' => DB::table('users')->where('id', $user)->value('pilot_id'),
            'action' => $action, 'effective_date' => '2000-01-01',
            'reviewer_role' => $role, 'reviewer_discord_id' => '100000000000000001',
        ]);
        DB::table('vuscg_training_qualification_status')->updateOrInsert($scope, [
            'active' => $action === 'grant', 'last_event_id' => $event,
        ]);
        if ($target !== null) {
            DB::table('vuscg_training_qualification_sync')->insert([
                'event_id' => $event, 'target' => $target, 'state' => 'pending', 'next_attempt_at' => '2000-01-01',
            ]);
        }
        return $event;
    };

    $sync = static function (): void {
        check((new SyncQualifications())->handle(), 0, 'Worker command result');
        check(DB::getDefaultConnection(), 'website', 'Restore website connection');
    };
    foreach ([
        NewerCacheUser::class => 'flushLaratrustCache', OlderCacheUser::class => 'flushCache',
        BothCacheUser::class => 'flushLaratrustCache', ProtectedCacheUser::class => 'flushCache',
        RequiredArgumentCacheUser::class => 'flushCache',
    ] as $model => $method) {
        User::$variant = $model;
        User::$flushes = [];
        $grant = $enqueue('grant');
        $sync();
        check($queue($grant)->value('state'), 'complete', "Grant using $model");
        check(User::$flushes, [[$method, 0, 1, 1]], 'Cache sees committed pivot and job awaiting completion');
        check($attempt($grant), 'inserted', 'Managed IP association inserted');
        check($pivot()->value('vuscg_qualification_owner') !== null, true, 'New role receives ownership');
        $sync();
        check($pivot()->count(), 1, 'Worker rerun preserves exactly one role');
        check(count(User::$flushes), 1, 'Completed job does not flush again');
        $revoke = $enqueue('revoke');
        $sync();
        check($attempt($revoke), 'removed_managed', 'Owned revocation recorded');
        check($pivot()->count(), 0, 'Owned role removed');
        check(User::$flushes[1], [$method, 0, 0, 1], 'Cache sees committed removal');
    }

    $grant = $enqueue('grant');
    foreach ([User::class, InvalidCacheUser::class] as $model) {
        User::$variant = $model;
        $queue($grant)->update(['next_attempt_at' => '2000-01-01']);
        $sync();
        check($queue($grant)->value('state'), 'retry', "Incompatible cache API retries for $model");
        check($attempt($grant), 'unsupported_role_relation', 'Fail-closed diagnostic');
        check($pivot()->count(), 0, 'Incompatible API never changes the role');
    }
    // Rehearse a due retry for an existing native role with an already delivered award.
    DB::table('role_user')->insert($association);
    DB::table('vuscg_training_qualification_sync')->insert([
        'event_id' => $grant, 'target' => 'award', 'state' => 'complete', 'attempts' => 1, 'next_attempt_at' => '2000-01-01',
    ]);
    User::$variant = OlderCacheUser::class;
    $queue($grant)->update(['next_attempt_at' => '2000-01-01']);
    $sync();
    check($queue($grant)->value('state'), 'complete', 'Existing retry recovered');
    check($attempt($grant), 'preserved_existing', 'Manual role stays unclaimed');
    check($pivot()->count(), 1, 'Existing role remains unique');
    check($pivot()->value('vuscg_qualification_owner'), null, 'Manual ownership preserved');
    check((int) DB::table('vuscg_training_qualification_sync')->where(['event_id' => $grant, 'target' => 'award'])
        ->value('attempts'), 1, 'Completed award not replayed');
    $revoke = $enqueue('revoke');
    $sync();
    check($pivot()->count(), 1, 'Revocation preserves manual role');
    check($attempt($revoke), 'preserved_existing', 'Manual preservation recorded');
    $pivot()->delete();

    $grant = $enqueue('grant');
    User::$variant = BothCacheUser::class;
    User::$flushes = [];
    User::$failFlush = true;
    $sync();
    check($queue($grant)->value('state'), 'retry', 'Cache failure reschedules job');
    check($attempt($grant), 'native_database_or_model_error', 'Cache failure recorded');
    check($pivot()->count(), 1, 'Association survives cache failure');
    check($queue($grant)->value('next_attempt_at') > gmdate('Y-m-d H:i:s'), true, 'Retry backoff preserved');
    $sync();
    check(User::$flushes, [['flushLaratrustCache', 0, 1, 1]], 'Runtime failure neither falls back nor retries early');
    User::$failFlush = false;
    $queue($grant)->update(['next_attempt_at' => '2000-01-01']);
    $sync();
    check($queue($grant)->value('state'), 'complete', 'Due retry completes after cache recovers');
    check($attempt($grant), 'already_managed', 'Retry recognizes committed role');
    check($pivot()->count(), 1, 'Cache retry creates no duplicate');

    $pivot()->delete();
    $staleGrant = $enqueue('grant');
    $revoke = $enqueue('revoke');
    $sync();
    check($attempt($staleGrant), 'superseded', 'Delayed grant is superseded by revocation');
    check($pivot()->count(), 0, 'Delayed grant cannot restore a revoked instructor role');
    $staleRevoke = $enqueue('revoke');
    $latestGrant = $enqueue('grant');
    $sync();
    check($attempt($staleRevoke), 'superseded', 'Delayed revocation is superseded by new grant');
    check($attempt($latestGrant), 'inserted', 'Latest approved role is delivered');
    $pivot()->delete();
    $badStatus = $enqueue('revoke');
    DB::table('vuscg_training_qualification_status')->where('last_event_id', $badStatus)->update(['active' => true]);
    $sync();
    check($attempt($badStatus), 'qualification_state_mismatch', 'Conflicting status cannot turn revocation into grant');
    check($pivot()->count(), 0, 'Mismatched revocation has no native effect');
    $future = $enqueue('grant');
    DB::table('vuscg_training_qualification_events')->where('event_id', $future)->update([
        'effective_date' => DB::raw('DATE_ADD(UTC_DATE(), INTERVAL 1 DAY)'),
    ]);
    $sync();
    check($attempt($future), 'qualification_not_effective', 'An unexpired queue entry does not confer future authority');
    check($pivot()->count(), 0, 'Future role remains unapplied');

    config(['vuscg_qualifications' => config('vuscg_qualifications') + ['rating_enabled' => true, 'rating_code_column' => 'type']]);
    DB::table('typeratings')->insert([
        ['id' => 1, 'type' => 'HELI_USCG', 'active' => 1],
        ['id' => 2, 'type' => 'TRNHELI', 'active' => 1],
        ['id' => 3, 'type' => 'FWTRN', 'active' => 1],
    ]);
    $ratings = fn () => DB::table('typerating_user')->where('user_id', 4);
    $manualRatings = [['user_id' => 4, 'typerating_id' => 2], ['user_id' => 4, 'typerating_id' => 3]];
    $ratings()->insert($manualRatings);
    $grantRating = static function () use ($enqueue): string {
        $event = $enqueue('grant', 'mr', 'rw', 'type_rating');
        DB::table('vuscg_training_qualification_sync')->insert([
            'event_id' => $event, 'target' => 'award', 'state' => 'complete', 'next_attempt_at' => '2000-01-01',
        ]);
        return $event;
    };
    $manualTrack = $grantRating();
    $sync();
    check($attempt($manualTrack), 'inserted:trainee_preserved:2', 'Same-track manual trainee rating is preserved on graduation');
    check($ratings()->orderBy('typerating_id')->pluck('typerating_id')->map(fn ($id) => (int) $id)->all(), [1, 2, 3],
        'Qualified rating and both manual trainee ratings coexist');
    check($ratings()->where('typerating_id', 2)->value('vuscg_qualification_owner'), null, 'Manual trainee rating stays unowned');
    $revokeRating = $enqueue('revoke', 'mr', 'rw', 'type_rating');
    $sync();
    check($attempt($revokeRating), 'removed_managed', 'Revocation removes the exact managed qualified rating');
    check($ratings()->count(), 2, 'Revocation preserves both manual ratings');
    // The existing enrollment worker owns this exact, newly assigned pivot.
    $ratings()->where('typerating_id', 2)->delete();
    $ratings()->insert(['user_id' => 4, 'typerating_id' => 2,
        'vuscg_qualification_owner' => hash('sha256', 'vuscg-enrollment-v1:4:rw')]);
    $ownedTrack = $grantRating();
    $sync();
    check($attempt($ownedTrack), 'inserted:trainee_removed:2', 'Graduation removes only the exact same-track enrollment-owned rating');
    check($ratings()->orderBy('typerating_id')->pluck('typerating_id')->map(fn ($id) => (int) $id)->all(), [1, 3],
        'Other-track manual rating and new operational rating remain');

    DB::table('awards')->insert([['id' => 92, 'name' => 'Fixture MR'], ['id' => 93, 'name' => 'Other award']]);
    $awardConfig = config('vuscg_qualifications') + ['awards' => json_encode(['mr' => ['id' => 92, 'name' => 'Fixture MR']])];
    config(['vuscg_qualifications' => $awardConfig]);
    $awards = fn () => DB::table('user_awards')->where('user_id', 4);
    $mr = fn () => $awards()->where('award_id', 92);
    $awards()->insert([['user_id' => 4, 'award_id' => 92], ['user_id' => 4, 'award_id' => 93]]);
    $rwAward = $enqueue('grant', 'mr', 'rw', 'award');
    $fwAward = $enqueue('grant', 'mr', 'fw', 'award');
    $sync();
    check($attempt($rwAward), 'preserved_existing', 'Rotary grant leaves a manual award unowned');
    check($attempt($fwAward), 'preserved_existing', 'Fixed wing grant leaves a manual award unowned');
    check($mr()->value('vuscg_qualification_owner'), null, 'Manual MR award has no integration marker');
    $enqueue('revoke', 'mr', 'rw', 'award');
    $enqueue('revoke', 'mr', 'fw', 'award');
    $sync();
    check($mr()->count(), 1, 'Manual award survives revocation of both program scopes');

    $mr()->delete();
    $enqueue('grant', 'mr', 'rw', 'award');
    $enqueue('grant', 'mr', 'fw', 'award');
    $sync();
    check($mr()->count(), 1, 'Two qualifications share one managed award association');
    check($mr()->value('vuscg_qualification_owner') !== null, true, 'New MR award receives integration ownership');
    $enqueue('revoke', 'mr', 'rw', 'award');
    $sync();
    check($mr()->count(), 1, 'Revoking Rotary MR preserves the shared award while Fixed Wing MR remains active');
    $finalAwardRevoke = $enqueue('revoke', 'mr', 'fw', 'award');
    config(['vuscg_qualifications' => array_replace($awardConfig, ['awards' => json_encode(['mr' => ['id' => 93, 'name' => 'Other award']])])]);
    $sync();
    check($attempt($finalAwardRevoke), 'owned_association_mapping_changed', 'A changed mapping is sent to reconciliation');
    check($awards()->count(), 2, 'Neither a managed award nor an unrelated manual award is removed on mapping drift');
    config(['vuscg_qualifications' => $awardConfig]);
    DB::table('vuscg_training_qualification_sync')->where('event_id', $finalAwardRevoke)->update(['next_attempt_at' => '2000-01-01']);
    $sync();
    check($attempt($finalAwardRevoke), 'removed_managed', 'Verified mapping resumes the owned-only revocation');
    check($mr()->count(), 0, 'Last scoped revocation removes the integration award');
    check($awards()->count(), 1, 'Unrelated manual award remains');
    $vipAward = ['user_id' => 4, 'award_id' => 21];
    $vip = fn () => DB::table('user_awards')->where($vipAward);
    $vipJob = fn (string $event) => DB::table('vuscg_training_qualification_sync')->where(['event_id' => $event, 'target' => 'award']);
    $ready = static fn (string $event) => $vipJob($event)->update(['next_attempt_at' => '2000-01-01']);
    $mapping = ['vip' => ['id' => 21, 'name' => 'VIP Rated'], 'mr' => ['id' => 92, 'name' => 'Fixture MR']];
    $setting = static function (bool $enabled, array $map) use ($awardConfig): void {
        config(['vuscg_qualifications' => array_replace($awardConfig, [
            'vip_award_enabled' => $enabled, 'awards' => json_encode($map, JSON_THROW_ON_ERROR),
        ])]);
    };
    DB::table('awards')->insert(['id' => 21, 'name' => 'VIP Rated']);
    $setting(false, $mapping);
    $disabled = $enqueue('grant', 'vip', '', 'award', 'instructor_pilot');
    $sync();
    check($vipJob($disabled)->value('state'), 'pending', 'Disabled VIP job remains pending');
    check((int) $vipJob($disabled)->value('attempts'), 0, 'Disabled VIP job uses no attempts');
    check($attempt($disabled), null, 'Disabled VIP writes no attempt receipt');
    check($vip()->count(), 0, 'Disabled VIP grants no award');

    DB::table('user_awards')->insert($vipAward);
    $setting(true, $mapping);
    $sync();
    check($attempt($disabled), 'preserved_existing', 'A verified IP may grant VIP while the existing manual award is preserved');
    check($vip()->value('vuscg_qualification_owner'), null, 'The worker cannot claim a manual VIP award');
    $manualRevoke = $enqueue('revoke', 'vip', '', 'award');
    $sync();
    check($attempt($manualRevoke), 'preserved_existing', 'Command Staff revocation preserves the manual VIP award');
    check($vip()->count(), 1, 'Manual VIP award survives revocation');
    $vip()->delete();

    $olderGrant = $enqueue('grant', 'vip', '', 'award', 'instructor_pilot');
    $currentRevoke = $enqueue('revoke', 'vip', '', 'award');
    $badMapping = array_replace($mapping, ['vip' => ['id' => 93, 'name' => 'Other award']]);
    $setting(true, $badMapping);
    $sync();
    check($attempt($olderGrant), 'superseded', 'A stale VIP grant resolves before bad mapping validation');
    check($attempt($currentRevoke), 'verified_award_id_mismatch', 'The current VIP revoke rejects a different configured award ID');
    check($vip()->count(), 0, 'The stale VIP grant cannot restore a revoked award');
    $setting(true, $mapping);
    $ready($currentRevoke);
    $sync();
    check($attempt($currentRevoke), 'already_absent', 'The matching mapping retries the current revocation');

    $olderRevoke = $enqueue('revoke', 'vip', '', 'award');
    $currentGrant = $enqueue('grant', 'vip', '', 'award', 'instructor_pilot');
    DB::table('awards')->where('id', 21)->update(['name' => 'Different native award name']);
    $sync();
    check($attempt($olderRevoke), 'superseded', 'Old revocation is inert after a newer grant');
    check($attempt($currentGrant), 'award_mapping_mismatch', 'The worker independently checks the installed award name');
    check($vip()->count(), 0, 'A native name mismatch has no effect');

    DB::table('awards')->where('id', 21)->update(['name' => 'VIP Rated']);
    $ready($currentGrant);
    UserAward::$interruptSave = true;
    $sync();
    check($attempt($currentGrant), 'native_database_or_model_error', 'An interruption leaves a durable retry receipt');
    check($vip()->count(), 0, 'The failed native insert rolls back');
    check($vipJob($currentGrant)->value('state'), 'retry', 'Interrupted award remains retryable');
    UserAward::$interruptSave = false;
    $ready($currentGrant);
    $sync();
    $marker = hash('sha256', 'vuscg-qualification-v1:4:vip:award');
    check($attempt($currentGrant), 'inserted', 'Retry applies the approved VIP award');
    check($vip()->value('vuscg_qualification_owner'), $marker, 'The existing native ownership marker is used');
    $sync();
    check($vip()->count(), 1, 'A completed job does not duplicate the award');

    DB::table('user_awards')->insert($vipAward);
    $managedRevoke = $enqueue('revoke', 'vip', '', 'award');
    $sync();
    check($attempt($managedRevoke), 'removed_managed', 'Command Staff removes exactly the owned VIP award');
    check($vip()->count(), 1, 'An overlapping manual VIP award survives managed revocation');
    check($vip()->value('vuscg_qualification_owner'), null, 'Overlapping manual ownership is unchanged');
    check($awards()->where('award_id', 93)->count(), 1, 'Unrelated native award is unchanged');

    $wrongScope = $enqueue('grant', 'vip', 'rw', 'award');
    DB::table('user_awards')->insert($vipAward + ['vuscg_qualification_owner' => $marker]);
    $ambiguousRevoke = $enqueue('revoke', 'vip', '', 'award');
    $sync();
    check($attempt($wrongScope), 'invalid_vip_award_target', 'A program-scoped VIP job is rejected');
    check($attempt($ambiguousRevoke), 'invalid_vip_award_target', 'Ambiguous VIP scope blocks organization-wide removal');
    check($vip()->where('vuscg_qualification_owner', $marker)->count(), 1, 'The managed award survives an inconsistent ledger');
    DB::table('vuscg_training_qualification_status')->where('last_event_id', $wrongScope)->delete();
    $ready($ambiguousRevoke);
    $sync();
    check($attempt($ambiguousRevoke), 'removed_managed', 'Retry applies the verified organization-wide revocation');
    $wrongTarget = $enqueue('grant', 'vip', '', 'ip_role');
    $sync();
    check($attempt($wrongTarget), 'invalid_vip_award_target', 'VIP cannot project a native role');
    check($pivot()->count(), 0, 'No role was created by VIP');
    $history = $enqueue('grant', 'vip', '', 'award', user: 4, overrides: ['candidate_id' => 10]);
    $sync();
    check($attempt($history), 'historical_audit_only', 'Injected historical VIP job stays audit-only');
    check($vip()->count(), 1, 'Historical VIP does not change the manual association');

    // The preview sees existing decisions with no job, never admits work, and works while the worker gate is paused.
    DB::table('users')->insert([
        ['id' => 5, 'pilot_id' => 2076], ['id' => 6, 'pilot_id' => 2077],
        ['id' => 7, 'pilot_id' => 2078], ['id' => 8, 'pilot_id' => 2079],
    ]);
    $reviewGrant = $enqueue('grant', 'vip', '', null, user: 5);
    $preservedGrant = $enqueue('grant', 'vip', '', null, user: 6);
    DB::table('user_awards')->insert(['user_id' => 6, 'award_id' => 21]);
    $reviewRemoval = $enqueue('revoke', 'vip', '', null, user: 7);
    DB::table('user_awards')->insert(['user_id' => 7, 'award_id' => 21,
        'vuscg_qualification_owner' => hash('sha256', 'vuscg-qualification-v1:7:vip:award')]);
    $deletedPilotGrant = $enqueue('grant', 'vip', '', null, user: 8);
    DB::table('users')->where('id', 8)->update(['deleted_at' => '2000-01-01 00:00:00']);
    $setting(false, $mapping);
    $previewSnapshot = static function (): array {
        $keys = ['user_awards' => 'id', 'role_user' => 'user_id', 'typerating_user' => 'typerating_id',
            'vuscg_training_qualification_events' => 'event_id', 'vuscg_training_qualification_status' => 'last_event_id',
            'vuscg_training_qualification_sync' => 'event_id', 'vuscg_training_qualification_sync_attempts' => 'seq'];
        return array_map(static fn ($table, $key) => DB::table($table)->orderBy($key)->get()
            ->map(static fn ($row) => (array) $row)->all(), array_keys($keys), array_values($keys));
    };
    $beforePreview = $previewSnapshot();
    $preview = new SyncQualifications();
    $preview->options = ['preview-vip' => true, 'after-user' => '4'];
    check($preview->handle(), 0, 'Scoped preview command succeeds with the VIP worker disabled');
    check(DB::getDefaultConnection(), 'website', 'Preview restores the website connection');
    check($previewSnapshot(), $beforePreview, 'Preview changes no native associations, decisions, jobs, or receipts');
    check(count($preview->tables), 1, 'Preview returns one bounded table');
    [$columns, $rows] = $preview->tables[0];
    check($columns, ['Native user', 'Current event', 'Decision', 'Native award', 'Award job', 'Review'], 'Preview columns');
    $reviewReasons = array_column($rows, 5, 1);
    check($reviewReasons[$reviewGrant] ?? null, 'Needs review to queue grant', 'Review-only missing award is visible');
    check($reviewReasons[$preservedGrant] ?? null, 'Preserve existing native award', 'Manual award is described without claiming ownership');
    check($reviewReasons[$reviewRemoval] ?? null, 'Needs review to queue removal', 'Owned award after revocation is visible');
    check($reviewReasons[$deletedPilotGrant] ?? null, 'Review ledger or native identity mismatch', 'A soft-deleted pilot cannot be proposed for award work');
    check(isset($reviewReasons[$history]), false, 'Preview honors the native user cursor');

    echo "Qualification role cache, ordering, owned award/rating cleanup and VIP delivery/preview passed on MySQL {$server->version}.\n";
}
