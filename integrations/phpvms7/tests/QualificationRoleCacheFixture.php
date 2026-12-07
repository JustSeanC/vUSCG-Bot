<?php

// Run the real worker and Eloquent morph relation against a disposable MySQL writer.
namespace Illuminate\Console {
    abstract class Command
    {
        public const SUCCESS = 0, FAILURE = 1;
        public function option(string $name): ?string { return null; }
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
        public $timestamps = false;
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
    use App\Models\{BothCacheUser, InvalidCacheUser, NewerCacheUser, OlderCacheUser, ProtectedCacheUser, RequiredArgumentCacheUser, User};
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
        'users (id INT PRIMARY KEY, pilot_id INT)',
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
    $enqueue = static function (string $action, string $qualification = 'ip', string $program = '', string $target = 'ip_role'): string {
        static $sequence = 0;
        $event = sprintf('00000000-0000-0000-0000-%012d', ++$sequence);
        $scope = ['user_id' => 4, 'qualification_id' => $qualification, 'program_id' => $program];
        DB::table('vuscg_training_qualification_events')->insert($scope + [
            'event_id' => $event, 'public_pilot_id' => 2075, 'action' => $action, 'effective_date' => '2000-01-01',
            'reviewer_role' => 'command_staff', 'reviewer_discord_id' => '100000000000000001',
        ]);
        DB::table('vuscg_training_qualification_status')->updateOrInsert($scope, [
            'active' => $action === 'grant', 'last_event_id' => $event,
        ]);
        DB::table('vuscg_training_qualification_sync')->insert([
            'event_id' => $event, 'target' => $target, 'state' => 'pending', 'next_attempt_at' => '2000-01-01',
        ]);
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
    echo "Qualification role cache, ordering and owned award/rating cleanup passed on MySQL {$server->version}.\n";
}
