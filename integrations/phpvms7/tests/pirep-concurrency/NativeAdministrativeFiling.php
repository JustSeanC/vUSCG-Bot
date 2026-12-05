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

function staffReport(array $payload, bool $status = false): array
{
    $route = $status ? 'manual/status' : 'manual';
    $request = signedTraining('/api/vuscgcustom/discord-flight/'.$route, $payload, config('vuscg_discord_flight.manual_secret'));
    $controller = new DiscordFlightController();

    return ($status ? $controller->manualStatus($request) : $controller->manual($request))->getData(true);
}

$role = new Role();
$role->name = 'Synthetic R04 authority';
$role->save();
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
check(staffReport($sameAirport)['code'] === 'unauthorized', 'No administration without explicit native role configuration');
config(['vuscg_discord_flight.manual_admin_role_ids' => (string) $role->id]);
check(staffReport(array_replace($sameAirport, ['discord_id' => '200000000000000001']))['code'] === 'unauthorized',
    'Linked pilot without native staff role is denied');
check(staffReport(array_replace($sameAirport, ['pilot_number' => 9999]))['code'] === 'identity', 'Unknown native pilot denied');
check(staffReport(array_replace($sameAirport, ['relocate' => true]))['code'] === 'invalid', 'Staff relocation denied on the signed route');
$self = $sameAirport;
unset($self['pilot_number']);
check(staffReport($self)['code'] === 'airport', 'Staff self-filing retains native departure checks');

$db->table('aircraft')->where('id', 7)->update(['status' => 'M']);
check(staffReport($sameAirport)['code'] === 'aircraft', 'Non-operational aircraft remains ineligible');
$db->table('aircraft')->where('id', 7)->update(['status' => 'A']);
$db->table('ranks')->insert(['id' => 102, 'name' => 'Synthetic rank without fleet access']);
$db->table('users')->where('id', 7)->update(['rank_id' => 102]);
settingFixture('pireps.restrict_aircraft_to_rank', true);
check(staffReport($sameAirport)['code'] === 'aircraft', 'Staff filing checks fleet eligibility for the selected pilot');
$db->table('users')->where('id', 7)->update(['rank_id' => 101]);
settingFixture('pireps.restrict_aircraft_to_rank', false);

// Populate native occupancy through the real desktop start service, then release it through native authority.
fleetStart(7, 7);
check(staffReport($sameAirport)['code'] === 'conflict', 'Desktop active occupancy blocks staff filing');
$active = $db->table('pireps')->where(['user_id' => 7, 'aircraft_id' => 7, 'state' => 0])->sole();
$db->transaction(fn () => app(\Modules\OperationsCenter\Completion\NativeDisposition::class)->abort($db, $active));
$reservation = \Modules\OperationsCenter\Database\LifecycleTables::table($db, 'oc_flight_occupancy')
    ->where('actor_id', 7);
$reservation->delete();

$final = staffReport($sameAirport);
check($final['code'] === 'committed', 'Authorized same-airport filing: '.$final['code']);
$report = Pirep::query()->findOrFail($final['outcome']['pirep_id']);
$receipt = $db->table('vuscg_discord_flight_receipts')->where('pirep_id', $report->id)->sole();
check((int) $receipt->user_id === 6 && (int) $report->user_id === 7 && $report->dpt_airport_id === $report->arr_airport_id,
    'Receipt attributes the operation to staff and the native PIREP to the target pilot');
check((float) $final['outcome']['distance'] === 0.0 && staffReport($sameAirport, true) === $final
    && staffReport($sameAirport) === $final, 'Zero-distance report and exact signed status and retry');
check(staffReport(array_replace($sameAirport, ['minutes' => 37]))['code'] === 'conflict',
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
$training = staffReport($delayed);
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
