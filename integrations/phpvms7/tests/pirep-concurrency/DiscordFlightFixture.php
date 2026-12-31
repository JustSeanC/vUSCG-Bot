<?php

declare(strict_types=1);

// Substitute only the installed environment gate. Use the pinned authority, movement policy,
// native PirepService and actual VuscgCustom controller on disposable MySQL.
namespace Modules\OperationsCenter\Flight {
    final class FlightGate
    {
        public static function enabled(): bool { return true; }
        public function database(): \Illuminate\Database\Connection { return \Illuminate\Support\Facades\DB::connection(); }
    }
}

namespace {
    use App\Models\Pirep;
    use App\Services\PirepService;
    use App\Services\UserService;
    use Illuminate\Http\Request;
    use Illuminate\Support\Facades\DB;
    use Modules\OperationsCenter\Flight\FlightGate;
    use Modules\OperationsCenter\Legacy\LegacyAuthority;
    use Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController;
    use Modules\VuscgCustom\Services\DiscordFlightCommands;

    $reference = getenv('PIREP_FIXTURE_OC') ?: throw new RuntimeException('Pinned Operations Center module required');
    putenv('PIREP_FIXTURE_OC');
    define('PIREP_FIXTURE_BOOTSTRAP_ONLY', true);
    require __DIR__.'/ConcurrencyFixture.php';
    putenv('PIREP_FIXTURE_OC='.$reference);

    foreach (['Access/BoundaryFailure.php', 'Access/ProductionObservation.php', 'Auth/NativePilotPolicy.php',
        'Database/LifecycleTables.php', 'Flight/TrainingReview.php', 'Legacy/LegacySchema.php', 'Legacy/LegacyAuthority.php',
        'Movement/MovementGuard.php', 'Tracking/TelemetryBatch.php'] as $file) {
        require $reference.'/'.$file;
    }
    foreach (['Services/DiscordFlightCommands.php', 'Services/DiscordFlightMovement.php', 'Http/Controllers/Api/DiscordFlightController.php'] as $file) {
        require $module.'/'.$file;
    }

    function filled(mixed $value): bool { return $value !== null && $value !== ''; }

    $users = new class extends UserService {
        public function __construct() {}
        public function aircraftAllowed($user, $aircraft_id) { return true; }
    };
    $gate = new FlightGate();
    app()->instance(DiscordFlightCommands::class, new DiscordFlightCommands($gate, new LegacyAuthority($gate), $service, $users));
    app('config')->set('operations-center', [
        'legacy_coexistence_enabled' => true, 'flight_movement_enabled' => true, 'initial_training_program' => 'initial',
    ]);
    app('config')->set('vuscg_discord_flight', [
        'enabled' => true, 'manual_secret' => str_repeat('b', 64), 'move_secret' => str_repeat('c', 64),
        'relocator_role_ids' => '1', 'manual_flight_number' => '1234',
    ]);

    function signed(string $operation, array $input, bool $status = false, ?string $signAs = null): array
    {
        $path = '/api/vuscgcustom/discord-flight/'.$operation.($status ? '/status' : '');
        $body = json_encode($input, JSON_THROW_ON_ERROR);
        $nonce = bin2hex(random_bytes(16));
        $timestamp = (string) time();
        $signature = hash_hmac('sha256', implode("\n", ['POST', $path, $timestamp, $nonce, $body]),
            config('vuscg_discord_flight.'.($signAs ?? $operation).'_secret'));
        $request = Request::create('https://fixture.test'.$path, 'POST', [], [], [], [
            'CONTENT_TYPE' => 'application/json', 'HTTP_X_VUSCG_TIMESTAMP' => $timestamp,
            'HTTP_X_VUSCG_NONCE' => $nonce, 'HTTP_X_VUSCG_SIGNATURE' => $signature,
        ], $body);
        $method = $operation.($status ? 'Status' : '');
        $response = (new DiscordFlightController())->$method($request);
        return $response->getData(true);
    }

    function input(int $suffix, bool $relocate = true): array
    {
        return ['request_id' => '1000000000000000'.str_pad((string) $suffix, 2, '0', STR_PAD_LEFT),
            'discord_id' => '200000000000000001', 'registration' => 'C42',
            'dep' => 'KAAA', 'arr' => 'KBBB', 'minutes' => 45, 'route' => null, 'notes' => 'Fixture',
            'distance' => 40, 'relocate' => $relocate];
    }

    if (($argv[1] ?? null) === 'file') {
        echo json_encode(signed('manual', input((int) $argv[2])), JSON_THROW_ON_ERROR)."\n";
        exit;
    }

    $version = seedFixture();
    DB::unprepared(file_get_contents(__DIR__.'/../../discord-flight-receipts.sql'));
    DB::statement('ALTER TABLE users ADD deleted_at DATETIME, ADD email_verified_at DATETIME, ADD pilot_id INT, ADD airline_id INT');
    DB::statement('ALTER TABLE aircraft ADD registration VARCHAR(16)');
    DB::statement('ALTER TABLE pireps ADD airline_id INT, ADD flight_number VARCHAR(5), ADD event_id INT,
        ADD dpt_airport_id VARCHAR(4), ADD source_name VARCHAR(50), ADD notes TEXT, ADD distance DECIMAL(8,2),
        ADD block_off_time DATETIME,
        ADD oc_active_pilot INT UNSIGNED GENERATED ALWAYS AS (IF(deleted_at IS NULL AND state IN (0,7), user_id, NULL)) STORED,
        ADD oc_active_tail INT UNSIGNED GENERATED ALWAYS AS (IF(deleted_at IS NULL AND state IN (0,7), aircraft_id, NULL)) STORED,
        ADD UNIQUE KEY oc_active_pilot (oc_active_pilot), ADD UNIQUE KEY oc_active_tail (oc_active_tail)');
    foreach ([
        'airlines (id INT PRIMARY KEY)', 'airports (id VARCHAR(4) PRIMARY KEY, lat DOUBLE, lon DOUBLE)',
        'pirep_fields (id INT PRIMARY KEY, required TINYINT)', 'discord_links (discord_id VARCHAR(20) PRIMARY KEY, pilot_id INT UNIQUE)',
        'vuscg_training_programs (program_id VARCHAR(32) PRIMARY KEY)',
        'vuscg_training_enrollments (user_id INT, program_id VARCHAR(32), active TINYINT, completion_qualification_event_id VARCHAR(36))',
        'vuscg_training_records (pirep_id VARCHAR(64), voided_at DATETIME)',
        'oc_legacy_commands (actor_id INT, kind VARCHAR(8), operation_key VARCHAR(36), digest CHAR(64), pirep_id VARCHAR(36),
            PRIMARY KEY(actor_id,kind,operation_key))',
        'oc_flight_starts (flight_id VARCHAR(36), pirep_id VARCHAR(36))',
        'oc_flight_occupancy (actor_id INT, aircraft_id INT, flight_id VARCHAR(36))',
        'oc_movement_generations (participant VARCHAR(8), native_id INT, generation INT, PRIMARY KEY(participant,native_id))',
        'oc_movement_filing (pirep_id VARCHAR(36), participant VARCHAR(8), native_id INT, generation INT, origin VARCHAR(4),
            PRIMARY KEY(pirep_id,participant))',
        'oc_movement_decisions (pirep_id VARCHAR(36), participant VARCHAR(8), transition_id VARCHAR(64),
            destination VARCHAR(4), decision VARCHAR(32), PRIMARY KEY(pirep_id,participant,transition_id))',
    ] as $ddl) DB::statement('CREATE TABLE '.$ddl.' ENGINE=InnoDB');

    DB::table('airlines')->insert(['id' => 1]);
    DB::table('airports')->insert([['id' => 'KAAA'], ['id' => 'KBBB'], ['id' => 'KCCC']]);
    DB::table('vuscg_training_programs')->insert(['program_id' => 'initial']);
    DB::table('discord_links')->insert(['discord_id' => input(1)['discord_id'], 'pilot_id' => 2500]);

    function resetFlight(): void
    {
        resetFixture();
        foreach (['pireps', 'vuscg_discord_flight_receipts', 'vuscg_training_enrollments', 'vuscg_training_records',
            'oc_legacy_commands', 'oc_movement_generations', 'oc_movement_filing', 'oc_movement_decisions'] as $table) {
            DB::table($table)->delete();
        }
        DB::table('ranks')->where('id', 1)->update(['auto_approve_manual' => 1]);
        DB::table('users')->where('id', 1)->update(['pilot_id' => 2500, 'airline_id' => 1, 'email_verified_at' => '2026-01-01']);
        DB::table('aircraft')->where('id', 1)->update(['registration' => 'C42']);
    }

    resetFlight();
    $manual = signed('manual', input(1));
    expectSame($manual['code'], 'committed', 'Eligible manual filing');
    expectSame($manual['outcome']['registration'], 'C42', 'Filed native registration');
    expectSame($manual['outcome']['state'], 2, 'Native auto-approval');
    expectSame($manual['outcome']['pilot_movement'], 'moved', 'Native pilot relocation');
    expectSame($manual['outcome']['aircraft_movement'], 'moved', 'Native tail relocation');
    expectSame(signed('manual', input(1)), $manual, 'Manual duplicate receipt');
    expectSame(signed('manual', input(1), true), $manual, 'Lost response status');
    expectSame(signed('manual', input(1, false))['code'], 'conflict', 'Changed input with same key');
    expectSame(DB::table('pireps')->count(), 1, 'Exactly one native report');
    expectSame(array_slice(counterEvidence(), 0, 3), [145, 4, 245], 'Exactly one native credit');
    expectSame(DB::table('acars')->count(), 0, 'No simulated telemetry');
    expectSame((int) DB::table('aircraft')->value('fuel_onboard'), 200, 'No invented fuel changes');

    resetFlight();
    DB::table('vuscg_training_enrollments')->insert(['user_id' => 1, 'program_id' => 'initial', 'active' => 1]);
    $manual = signed('manual', array_replace(input(2, false), ['registration' => '42']));
    expectSame($manual['outcome']['registration'], 'C42', 'Manual shorthand resolves to the native registration');
    expectSame($manual['outcome']['state'], 1, 'Initial trainee held despite auto-approval rank');
    expectSame(array_slice(counterEvidence(), 0, 3), [100, 3, 200], 'Pending report earned no credit');
    $id = $manual['outcome']['pirep_id'];
    DB::table('vuscg_training_records')->insert(['pirep_id' => $id]);
    try {
        $service->review($id, 2, PirepService::reviewRevision(Pirep::findOrFail($id)));
        throw new RuntimeException('Linked review must remain held');
    } catch (\Modules\OperationsCenter\Access\BoundaryFailure $e) {
        expectSame($e->problemCode, 'LEGACY_TRAINING_HOLD', 'Native training prerequisite');
    }
    DB::table('vuscg_training_records')->delete();
    $service->review($id, 2, PirepService::reviewRevision(Pirep::findOrFail($id)));
    expectSame(array_slice(counterEvidence(), 0, 3), [145, 4, 245], 'Acceptance applied native credit');
    expectSame(array_slice(counterEvidence(), 4, 2), ['KAAA', 'KAAA'], 'Relocation choice survives later review');

    resetFlight();
    DB::table('ranks')->where('id', 1)->update(['auto_approve_manual' => 0]);
    $manual = signed('manual', input(3));
    expectSame($manual['outcome']['aircraft_movement'], 'pending', 'Pending movement is not immediate');
    $id = $manual['outcome']['pirep_id'];
    $move = ['request_id' => input(4)['request_id'], 'discord_id' => input(4)['discord_id'], 'registration' => '42',
        'airport' => 'KCCC', 'status' => 'M', 'reason' => 'Fixture ferry'];
    expectSame(signed('move', $move, signAs: 'manual')['code'], 'unauthorized', 'Separate move signing authority');
    DB::table('role_user')->delete();
    expectSame(signed('move', $move)['code'], 'unauthorized', 'Native staff permission required');
    DB::table('role_user')->insert(['role_id' => 1, 'user_id' => 1]);
    DB::table('oc_flight_occupancy')->insert(['aircraft_id' => 1]);
    expectSame(signed('move', $move)['code'], 'conflict', 'Occupied tail cannot be moved');
    DB::table('oc_flight_occupancy')->delete();
    $result = signed('move', $move);
    expectSame($result['outcome'], ['from' => 'KAAA', 'to' => 'KCCC', 'status_before' => 'A', 'status_after' => 'M',
        'registration' => 'C42'], 'Staff move, status and native registration');
    expectSame(signed('move', $move) == $result, true, 'Move retry uses receipt');
    $service->review($id, 2, PirepService::reviewRevision(Pirep::findOrFail($id)));
    expectSame(array_slice(counterEvidence(), 4, 2), ['KBBB', 'KCCC'], 'Delayed credit kept staff aircraft relocation');
    expectSame(DB::table('aircraft')->value('status'), 'M', 'Delayed credit kept staff aircraft status');

    resetFlight();
    foreach (['R', 'C'] as $status) {
        DB::table('aircraft')->where('id', 1)->update(['status' => $status]);
        expectSame(signed('manual', input(5))['code'], 'aircraft', 'Inactive tail is excluded from manual filing');
    }
    expectSame(signed('manual', array_replace(input(6), ['registration' => 'MISSING']))['code'], 'aircraft', 'Unknown aircraft');
    expectSame(signed('manual', array_replace(input(6), ['arr' => 'ZZZZ']))['code'], 'airport', 'Unknown airport');
    expectSame(signed('manual', array_replace(input(6), ['minutes' => 2001]))['code'], 'invalid', 'Invalid minutes');
    expectSame(signed('manual', array_replace(input(6), ['discord_id' => '900000000000000001']))['code'], 'identity', 'Unlinked caller');

    resetFlight();
    $children = [];
    for ($i = 0; $i < 2; $i++) {
        $process = proc_open([PHP_BINARY, __FILE__, 'file', '7'], [1 => ['pipe', 'w'], 2 => STDERR], $pipes);
        $children[] = [$process, $pipes[1]];
    }
    $responses = [];
    foreach ($children as [$process, $pipe]) {
        $workerOutput = stream_get_contents($pipe);
        try {
            $responses[] = json_decode($workerOutput, true, 8, JSON_THROW_ON_ERROR);
        } catch (JsonException $error) {
            throw new RuntimeException('Invalid fixture worker response: '.$workerOutput, previous: $error);
        }
        fclose($pipe);
        expectSame(proc_close($process), 0, 'Concurrent filing worker');
    }
    expectSame($responses[0]['code'], 'committed', 'Concurrent first filing');
    expectSame($responses[0], $responses[1], 'Concurrent duplicate receipt');
    expectSame(DB::table('pireps')->count(), 1, 'Concurrent filing count');
    expectSame(array_slice(counterEvidence(), 0, 3), [145, 4, 245], 'Concurrent credit exactly once');
    echo "Discord command native filing, review and movement fixture passed on {$version}.\n";
}
