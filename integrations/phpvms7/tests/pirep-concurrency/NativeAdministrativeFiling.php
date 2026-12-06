<?php

declare(strict_types=1);

// Included after the isolated Sequence 8 phpVMS/SmartCARS regression cases.
use App\Models\Pirep;
use App\Models\Role;
use App\Models\User;
use App\Services\PirepService;
use Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController;

if (($mode ?? '') !== 'training' || getenv('APP_ENV') !== 'testing'
    || getenv('DB_HOST') !== 'oc-mysql' || $db->getDatabaseName() !== 'oc_fixture_smartcars') {
    throw new LogicException('Use the disposable native training fixture.');
}

function discordManualReport(array $payload, bool $status = false): array
{
    $route = $status ? 'manual/status' : 'manual';
    $request = signedTraining('/api/vuscgcustom/discord-flight/'.$route, $payload, config('vuscg_discord_flight.manual_secret'));
    $controller = new DiscordFlightController();

    return ($status ? $controller->manualStatus($request) : $controller->manual($request))->getData(true);
}

$role = Role::query()->firstOrCreate(['id' => 1], ['name' => 'Synthetic R04 authority']);
$operator = User::query()->findOrFail(6);
$operator->roles()->attach($role->id);
$db->table('discord_links')->insert(['pilot_id' => 106, 'discord_id' => '200000000000000106']);
$grant = (string) \Illuminate\Support\Str::uuid();
$db->table('vuscg_training_qualification_events')->insert(['event_id' => $grant, 'user_id' => 7,
    'public_pilot_id' => 107, 'qualification_id' => 'mr', 'program_id' => 'rw', 'action' => 'grant',
    'effective_date' => '2025-01-01', 'created_at' => '2025-01-01 00:00:00']);
$db->table('vuscg_training_qualification_status')->insert(['user_id' => 7, 'qualification_id' => 'mr',
    'program_id' => 'rw', 'active' => true, 'last_event_id' => $grant]);

$sameAirport = [
    'request_id' => '100000000000040001', 'discord_id' => '200000000000000106', 'pilot_number' => 107,
    'registration' => 'FICT7', 'dep' => 'KBWI', 'arr' => 'KBWI', 'minutes' => 36,
    'route' => null, 'notes' => null, 'distance' => null, 'relocate' => false,
];
check(discordManualReport($sameAirport)['code'] === 'unauthorized', 'No administration without explicit native role configuration');
config(['vuscg_discord_flight.manual_admin_role_ids' => '1']);
check(discordManualReport(array_replace($sameAirport, ['discord_id' => '200000000000000001']))['code'] === 'unauthorized',
    'Linked pilot without native staff role is denied');
check(discordManualReport(array_replace($sameAirport, ['pilot_number' => 9999]))['code'] === 'identity', 'Unknown native pilot denied');
check(discordManualReport(array_replace($sameAirport, ['relocate' => true]))['code'] === 'invalid', 'Staff relocation denied on the signed route');

$db->table('aircraft')->where('id', 7)->update(['status' => 'M']);
check(discordManualReport($sameAirport)['code'] === 'aircraft', 'Non-operational aircraft remains ineligible');
$db->table('aircraft')->where('id', 7)->update(['status' => 'A']);
$db->table('ranks')->insert(['id' => 102, 'name' => 'Synthetic rank without fleet access', 'auto_promote' => false]);
$db->table('users')->where('id', 7)->update(['rank_id' => 102]);
settingFixture('pireps.restrict_aircraft_to_rank', true);
check(discordManualReport($sameAirport)['code'] === 'aircraft', 'Staff filing checks fleet eligibility for the selected pilot');
$db->table('users')->where('id', 7)->update(['rank_id' => 101]);
settingFixture('pireps.restrict_aircraft_to_rank', false);

// Populate native occupancy through the real desktop start service, then release it through native authority.
fleetStart(7, 7);
$occupied = discordManualReport($sameAirport);
check($occupied['code'] === 'conflict' && $occupied['reason'] === 'pilot_busy',
    'Desktop occupancy blocks staff filing with a pilot-specific reason');
$location = static function (string $viewer) {
    $request = signedTraining('/api/vuscgcustom/discord-flight/location', [
        'request_id' => '100000000000040099', 'discord_id' => $viewer, 'registrations' => ['FICT7'],
    ], config('vuscg_discord_flight.manual_secret'));
    return (new DiscordFlightController())->location($request)->getData(true);
};
$linked = $location('200000000000000106');
check($linked['code'] === 'observed' && str_contains($linked['outcome']['aircraft'][0]['availability'], '0107'),
    'The authorized signed location read identifies the reserving pilot and preserves zero padding');
$unlinked = $location('200000000000000999');
check($unlinked['code'] === 'identity' && $unlinked['outcome'] === null,
    'An unlinked location caller receives no reservation identity');
$active = $db->table('pireps')->where(['user_id' => 7, 'aircraft_id' => 7, 'state' => 0])->sole();
$auth = auth()->guard();
$previousViewer = $auth->user();
$auth->setUser(User::query()->findOrFail(7));
try {
    $manualForm = \App\Http\Requests\CreatePirepRequest::create('/pireps', 'POST', [
        'aircraft_id' => 7, 'dpt_airport_id' => 'KDCA', 'arr_airport_id' => 'KBWI',
        'notes' => 'Fixture retained notes', 'oc_manual_key' => (string) \Illuminate\Support\Str::uuid(),
    ]);
    $response = app(\App\Http\Controllers\Frontend\PirepController::class)->store($manualForm);
    check($response instanceof \Illuminate\Http\RedirectResponse && $response->getStatusCode() === 302
        && session()->get('_old_input.notes') === 'Fixture retained notes'
        && session()->get('_old_input.aircraft_id') === 7, 'Installed website redirects occupancy denial and keeps form inputs');
} finally {
    if ($previousViewer === null) $auth->forgetUser();
    else $auth->setUser($previousViewer);
}

$distanceUnits = config('phpvms.internal_units.distance');
config(['phpvms.internal_units.distance' => 'km']);
try {
    $db->transaction(static function () use ($db, $active): void {
        app(\Modules\OperationsCenter\Completion\NativeDisposition::class)->file($db, $active, [
            'arrival' => 'KDCA', 'activeMs' => 60000, 'startedUtcMs' => (int) now()->valueOf() - 60000,
            'endedUtcMs' => (int) now()->valueOf(), 'distanceNm' => 1.0, 'landingRateFpm' => -270,
        ], 'Synthetic round-trip metrics');
        $native = $db->table('pireps')->where('id', $active->id)->sole();
        check(abs((float) $native->distance - 1.852) < .011 && (float) $native->landing_rate === -270.0
            && $native->dpt_airport_id === $native->arr_airport_id && (int) $native->flight_time === 1,
            'Installed phpVMS cast preserves nonzero same-airport distance and signed touchdown rate');
        throw new LogicException('rollback-r06b-native-metrics-fixture');
    });
} catch (LogicException $failure) {
    if ($failure->getMessage() !== 'rollback-r06b-native-metrics-fixture') throw $failure;
} finally {
    config(['phpvms.internal_units.distance' => $distanceUnits]);
}
$db->transaction(fn () => app(\Modules\OperationsCenter\Completion\NativeDisposition::class)->abort($db, $active));
$reservation = \Modules\OperationsCenter\Database\LifecycleTables::table($db, 'oc_flight_occupancy')
    ->where('actor_id', 7);
$reservation->delete();

$final = discordManualReport($sameAirport);
check($final['code'] === 'committed', 'Authorized same-airport filing: '.$final['code']);
$report = Pirep::query()->findOrFail($final['outcome']['pirep_id']);
$receipt = $db->table('vuscg_discord_flight_receipts')->where('pirep_id', $report->id)->sole();
check((int) $receipt->user_id === 6 && (int) $report->user_id === 7 && $report->dpt_airport_id === $report->arr_airport_id,
    'Receipt attributes the operation to staff and the native PIREP to the target pilot');
check((float) $final['outcome']['distance'] === 0.0 && discordManualReport($sameAirport, true) === $final
    && discordManualReport($sameAirport) === $final, 'Zero-distance report and exact signed status and retry');
check(discordManualReport(array_replace($sameAirport, ['minutes' => 37]))['code'] === 'conflict',
    'Changed input is denied for the same durable request');
check((int) $report->state === 2 && $final['outcome']['credited']
    && (int) $db->table('users')->where('id', 7)->value('flight_time') === 36
    && (int) $db->table('aircraft')->where('id', 7)->value('flight_time') === 36
    && $db->table('users')->where('id', 7)->value('curr_airport_id') === 'KDCA'
    && $db->table('aircraft')->where('id', 7)->value('airport_id') === 'KDCA',
    'Immediate acceptance credits exactly once without moving either participant');

$delayed = array_replace($sameAirport, ['request_id' => '100000000000040002', 'pilot_number' => 101,
    'registration' => 'FICT1', 'minutes' => 19, 'arr' => 'KDCA']);
$pilotMinutes = (int) $db->table('users')->where('id', 1)->value('flight_time');
$aircraftMinutes = (int) $db->table('aircraft')->where('id', 1)->value('flight_time');
$training = discordManualReport($delayed);
check($training['code'] === 'committed' && $training['outcome']['state'] === 1, 'Target trainee stays pending');
$id = $training['outcome']['pirep_id'];
check(decideTraining($id)['code'] === 'training_record_required', 'Staff filing retains signed training review');
$db->table('vuscg_training_records')->insert(['pirep_id' => $id, 'outcome' => 'passed']);
check(decideTraining($id)['code'] === 'changed' && decideTraining($id)['code'] === 'not_pending',
    'Revision-aware signed native acceptance is applied exactly once');
check((int) $db->table('users')->where('id', 1)->value('flight_time') === $pilotMinutes + 19
    && (int) $db->table('aircraft')->where('id', 1)->value('flight_time') === $aircraftMinutes + 19
    && $db->table('users')->where('id', 1)->value('curr_airport_id') === 'KADW'
    && $db->table('aircraft')->where('id', 1)->value('airport_id') === 'KADW',
    'Delayed acceptance credits the trainee without changing newer locations');

echo "PASS native signed Discord R04 administrative filing, permissions, occupancy, review, duplicate requests, credit and movement\n";

// The ordinary pilot owns the report. Keep both native departure settings enabled for every case.
$db->table('discord_links')->insert(['pilot_id' => 107, 'discord_id' => '200000000000000107']);
$member = array_replace($sameAirport, ['request_id' => '100000000000040010', 'discord_id' => '200000000000000107',
    'dep' => 'KDCA', 'arr' => 'KDCA', 'minutes' => 20, 'relocate' => true]);
unset($member['pilot_number']);
check(discordManualReport(array_replace($member, ['pilot_number' => 106, 'relocate' => false]))['code'] === 'unauthorized',
    'Ordinary linked pilot cannot file on behalf of another pilot');
check(discordManualReport(array_replace($member, ['dep' => 'ZZZZ']))['code'] === 'airport', 'Manual filing requires native airports');
settingFixture('pireps.restrict_aircraft_to_typerating', true);
check(discordManualReport($member)['code'] === 'aircraft', 'Ordinary manual filing observes the native type-rating restriction');
settingFixture('pireps.restrict_aircraft_to_typerating', false);

fleetStart(7, 7);
check(discordManualReport($member)['code'] === 'conflict', 'A tracked flight blocks ordinary manual filing');
$active = $db->table('pireps')->where(['user_id' => 7, 'aircraft_id' => 7, 'state' => 0])->sole();
$db->table('pireps')->where('id', $active->id)->update(['state' => 7]);
check(discordManualReport($member)['code'] === 'conflict', 'A paused flight blocks ordinary manual filing');
$db->table('pireps')->where('id', $active->id)->update(['state' => 0]);
$db->transaction(fn () => app(\Modules\OperationsCenter\Completion\NativeDisposition::class)->abort($db, $active));
$reservation->delete();

check(setting('pilots.only_flights_from_current') && setting('pireps.only_aircraft_at_dpt_airport'),
    'Both native departure settings remain enabled');
$pilotRow = $db->table('users')->where('id', 7);
$tailRow = $db->table('aircraft')->where('id', 7);
$initialPilotMinutes = (int) $pilotRow->value('flight_time');
$initialTailMinutes = (int) $tailRow->value('flight_time');
foreach ([
    'same airport' => ['KDCA', 'KDCA', 'KDCA', 'KDCA', true],
    'pilot elsewhere' => ['KBWI', 'KDCA', 'KDCA', 'KBWI', true],
    'aircraft elsewhere' => ['KDCA', 'KBWI', 'KDCA', 'KADW', true],
    'both elsewhere' => ['KADW', 'KADW', 'KBWI', 'KDCA', false],
] as $case => [$pilotLocation, $tailLocation, $departure, $arrival, $relocate]) {
    $pilotRow->update(['curr_airport_id' => $pilotLocation]);
    $tailRow->update(['airport_id' => $tailLocation]);
    $member['request_id'] = (string) ((int) $member['request_id'] + 1);
    $input = array_replace($member, ['dep' => $departure, 'arr' => $arrival, 'relocate' => $relocate]);
    $result = discordManualReport($input);
    check($result['code'] === 'committed' && $result['outcome']['state'] === 2 && $result['outcome']['credited'],
        'Ordinary filing accepted for '.$case.': '.$result['code'].' state '.($result['outcome']['state'] ?? 'absent'));
    $filed = Pirep::query()->findOrFail($result['outcome']['pirep_id']);
    $audit = $db->table('vuscg_discord_flight_receipts')->where('pirep_id', $filed->id)->sole();
    check((int) $filed->user_id === 7 && $filed->dpt_airport_id === $departure && $filed->arr_airport_id === $arrival
        && (int) $audit->user_id === 7 && (bool) $audit->relocate === $relocate,
        'Ordinary report and receipt preserve native ownership, route and movement choice');
    check($departure !== $arrival || (float) $result['outcome']['distance'] === 0.0, 'Same-airport distance is zero');
    check(discordManualReport($input) === $result && discordManualReport($input, true) === $result, 'Ordinary signed filing and status replay safely');
    check(discordManualReport(array_replace($input, ['request_id' => (string) ((int) $input['request_id'] + 100)]))['code'] === 'duplicate',
        'A different request cannot file the same route again inside the native duplicate window');
    check($pilotRow->value('curr_airport_id') === ($relocate ? $arrival : $pilotLocation)
        && $tailRow->value('airport_id') === ($relocate ? $arrival : $tailLocation),
        'Native acceptance preserves the ordinary pilot\'s relocation choice');
}
check((int) $pilotRow->value('flight_time') === $initialPilotMinutes + 80
    && (int) $tailRow->value('flight_time') === $initialTailMinutes + 80,
    'All four accepted ordinary reports credit both participants exactly once');
echo "PASS ordinary Discord manual filing: same airport, both location settings, type ratings, active and paused occupancy, authorization, accounting and relocation\n";
