<?php

declare(strict_types=1);

namespace Modules\VuscgCustom\Services;

use App\Models\Aircraft;
use App\Models\Airline;
use App\Models\Airport;
use App\Models\Enums\AircraftStatus;
use App\Models\Enums\PirepSource;
use App\Models\Enums\PirepState;
use App\Models\Pirep;
use App\Models\PirepField;
use App\Models\User;
use App\Services\PirepService;
use App\Services\UserService;
use App\Support\Units\Distance;
use DomainException;
use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use Modules\OperationsCenter\Auth\NativePilotPolicy;
use Modules\OperationsCenter\Database\LifecycleTables;
use Modules\OperationsCenter\Flight\FlightGate;
use Modules\OperationsCenter\Flight\TrainingReview;
use Modules\OperationsCenter\Legacy\LegacyAuthority;
use Modules\OperationsCenter\Native\FleetReservations;

final class DiscordFlightCommands
{
    private const RECEIPTS = 'vuscg_discord_flight_receipts';

    public function __construct(
        private readonly FlightGate $gate,
        private readonly LegacyAuthority $authority,
        private readonly PirepService $pireps,
        private readonly UserService $users
    ) {}

    public static function valid(string $operation, array $input): bool
    {
        if ($operation === 'location') {
            $tails = $input['registrations'] ?? null;
            return count($input) === 3 && self::matches($input['request_id'] ?? null, '/\A[0-9]{17,20}\z/')
                && self::matches($input['discord_id'] ?? null, '/\A[0-9]{17,20}\z/')
                && is_array($tails) && array_is_list($tails) && count($tails) >= 1 && count($tails) <= 10
                && array_filter($tails, static fn ($tail) => !self::matches($tail, '/\A[A-Z0-9-]{1,16}\z/')) === []
                && count(array_unique($tails)) === count($tails);
        }
        $common = ['request_id', 'discord_id', 'registration'];
        $fields = $operation === 'move' ? ['airport', 'status', 'reason']
            : ['dep', 'arr', 'minutes', 'route', 'notes', 'distance', 'relocate'];
        $administrative = $operation === 'manual' && array_key_exists('pilot_number', $input);
        if ($administrative) $fields[] = 'pilot_number';
        $expected = array_merge($common, $fields);
        if (count($input) !== count($expected) || array_diff($expected, array_keys($input))
            || !self::matches($input['request_id'], '/\A[0-9]{17,20}\z/')
            || !self::matches($input['discord_id'], '/\A[0-9]{17,20}\z/')
            || !self::matches($input['registration'], '/\A[A-Z0-9-]{1,16}\z/')) {
            return false;
        }

        $airport = '/\A[A-Z0-9]{2,5}\z/';
        if ($operation === 'move') {
            return self::matches($input['airport'], $airport)
                && in_array($input['status'], [null, 'A', 'M', 'S', 'R', 'C'], true)
                && is_string($input['reason']) && trim($input['reason']) !== '' && mb_strlen($input['reason']) <= 250;
        }

        return self::matches($input['dep'], $airport) && self::matches($input['arr'], $airport)
            && is_int($input['minutes']) && $input['minutes'] >= 1 && $input['minutes'] <= 2000
            && is_bool($input['relocate']) && self::optionalText($input['route']) && self::optionalText($input['notes'])
            && (!$administrative || (is_int($input['pilot_number']) && $input['pilot_number'] >= 1
                && $input['pilot_number'] <= 4294967295 && $input['relocate'] === false))
            && ($input['distance'] === null || ((is_int($input['distance']) || is_float($input['distance']))
                && is_finite((float) $input['distance']) && $input['distance'] >= 0 && $input['distance'] <= 5000));
    }

    public function locations(array $input): array
    {
        $db = $this->gate->database();
        $actor = $this->actor($db, $input['discord_id'], null);
        if ((int) $actor->airline_id < 1) throw new DomainException('identity');
        $tails = $db->table('aircraft as aircraft')->join('subfleets as fleet', 'fleet.id', '=', 'aircraft.subfleet_id')
            ->where('fleet.airline_id', $actor->airline_id)->whereNull('fleet.deleted_at')->whereNull('aircraft.deleted_at')
            ->whereIn('aircraft.registration', $input['registrations'])->get(['aircraft.id', 'aircraft.registration', 'aircraft.status', 'aircraft.state']);
        $reservations = app(FleetReservations::class)->details($db, $tails->pluck('id')->all(), (int) $actor->airline_id);
        return ['aircraft' => $tails->map(static function ($tail) use ($reservations): array {
            $hold = $reservations[$tail->id] ?? null;
            $label = match (true) {
                $hold !== null => FleetReservations::label($hold),
                $tail->status !== 'A' => 'Unavailable',
                (int) $tail->state === 0 => 'Available',
                in_array((int) $tail->state, [1, 2], true) => 'In use',
                default => 'Availability unknown',
            };
            return ['registration' => strtoupper($tail->registration), 'availability' => $label];
        })->values()->all()];
    }

    public function run(string $operation, array $input, string $digest, bool $status): ?array
    {
        $db = $this->gate->database();
        if (!LifecycleTables::innoDb($db, $db->getDatabaseName(), [self::RECEIPTS, 'discord_links', 'vuscg_pirep_review_nonces'])) {
            throw new DomainException('policy');
        }
        $administrative = $operation === 'manual' && isset($input['pilot_number']);
        $rolePolicy = $operation === 'move' ? 'relocator_role_ids' : ($administrative ? 'manual_admin_role_ids' : null);
        $actor = $this->actor($db, $input['discord_id'], $rolePolicy);
        $actorId = (int) $actor->id;
        $receipt = $this->receipt($db, $operation, $input['request_id']);
        $prior = $this->outcome($receipt, $actorId, $digest);
        if ($prior !== null || $status) return $prior;

        $aircraft = $this->aircraft($input['registration']);
        $tailId = (int) $aircraft->id;
        if ($operation === 'move') {
            return $this->authority->moveAircraft($tailId, function () use ($db, $input, $digest, $receipt, $actorId, $tailId): array {
                $this->requireSameActor($db, $input['discord_id'], 'relocator_role_ids', $actorId);
                $prior = $this->outcome($receipt, $actorId, $digest);
                if ($prior !== null) return $prior;
                $tail = $this->aircraft($input['registration'], $tailId);
                $destination = $this->airport($input['airport']);
                $outcome = ['from' => $tail->airport_id, 'to' => $destination->id, 'status_before' => $tail->status];
                $tail->airport_id = $destination->id;
                if ($input['status'] !== null) $tail->status = $input['status'];
                if (!$tail->save()) throw new DomainException('conflict');
                $outcome['status_after'] = $tail->status;
                $outcome['registration'] = strtoupper($tail->registration);
                $db->table(self::RECEIPTS)->insert([
                    'operation' => 'move', 'request_id' => $input['request_id'], 'user_id' => $actorId,
                    'digest' => $digest, 'outcome' => json_encode($outcome, JSON_THROW_ON_ERROR),
                ]);
                // LegacyAuthority advances the generation before this transaction commits.
                return $outcome;
            });
        }

        $key = substr(hash('sha256', 'discord-manual:'.$input['request_id']), 0, 32);
        $key = substr($key, 0, 8).'-'.substr($key, 8, 4).'-'.substr($key, 12, 4).'-'.substr($key, 16, 4).'-'.substr($key, 20);
        $pilotId = $administrative ? (int) $this->pilot($input['pilot_number'])->id : $actorId;
        $this->authority->manual($actorId, $pilotId, $tailId, $key, $digest,
            function () use ($db, $input, $digest, $receipt, $actorId, $tailId, $pilotId, $rolePolicy, $administrative): Pirep {
            $actor = $this->requireSameActor($db, $input['discord_id'], $rolePolicy, $actorId);
            $pilot = $administrative ? $this->pilot($input['pilot_number'], $pilotId) : $actor;
            $tail = $this->aircraft($input['registration'], $tailId);
            return $this->file($db, $pilot, $tail, $input, $digest, $receipt, $actorId);
        });

        return $this->outcome($receipt, $actorId, $digest) ?? throw new DomainException('conflict');
    }

    private function file(Connection $db, User $pilot, Aircraft $tail, array $input, string $digest, Builder $receipt,
        int $actorId): Pirep
    {
        $number = (string) config('vuscg_discord_flight.manual_flight_number');
        if (!preg_match('/\A[0-9]{1,4}\z/', $number) || setting('pireps.disable_manual', false)
            || !Airline::query()->useWritePdo()->whereKey($pilot->airline_id)->exists()
            || PirepField::query()->useWritePdo()->where('required', true)->exists()) {
            throw new DomainException('policy');
        }
        $dep = $this->airport($input['dep']);
        $arr = $this->airport($input['arr']);
        if ($tail->status !== AircraftStatus::ACTIVE || !$this->users->aircraftAllowed($pilot, $tail->id)) {
            throw new DomainException('aircraft');
        }
        // Signed Discord manual PIREPs record past flights independently of current locations.
        $distance = $input['distance'] === null ? $this->distance($dep, $arr) : round((float) $input['distance'], 2);
        $pirep = new Pirep([
            'airline_id' => $pilot->airline_id, 'aircraft_id' => $tail->id, 'flight_number' => $number,
            'dpt_airport_id' => $dep->id, 'arr_airport_id' => $arr->id, 'flight_time' => $input['minutes'],
            'route' => $input['route'], 'notes' => $input['notes'],
            'distance' => $distance === null ? null : new Distance($distance, 'nmi'),
        ]);
        $pirep->user_id = $pilot->id;
        $pirep->state = PirepState::DRAFT;
        $pirep->source = PirepSource::MANUAL;
        $pirep->source_name = 'Discord Manual';
        if ($this->pireps->findDuplicate($pirep) !== false) throw new DomainException('duplicate');

        $pirep = $this->pireps->create($pirep);
        $db->table(self::RECEIPTS)->insert([
            'operation' => 'manual', 'request_id' => $input['request_id'], 'user_id' => $actorId,
            'digest' => $digest, 'pirep_id' => $pirep->id, 'relocate' => (int) $input['relocate'],
        ]);
        $manualReview = TrainingReview::needsManual($db, (int) $pilot->id, $pirep->id, false);
        $this->pireps->submit($pirep, $manualReview, true);
        $pirep->refresh();
        if (!in_array($pirep->state, [PirepState::PENDING, PirepState::ACCEPTED, PirepState::REJECTED], true)) {
            throw new DomainException('conflict');
        }
        $outcome = [
            'registration' => strtoupper($tail->registration),
            'pirep_id' => $pirep->id, 'pilot_number' => (string) $pilot->pilot_id, 'state' => $pirep->state,
            'credited' => $pirep->state === PirepState::ACCEPTED, 'distance' => $distance, 'aircraft_status' => $tail->status,
            'pilot_movement' => $this->movement($db, $pirep, 'pilot', $pilot->curr_airport_id, $input['relocate']),
            'aircraft_movement' => $this->movement($db, $pirep, 'aircraft', $tail->airport_id, $input['relocate']),
        ];
        if ($receipt->update(['outcome' => json_encode($outcome, JSON_THROW_ON_ERROR)]) !== 1) {
            throw new DomainException('conflict');
        }

        return $pirep;
    }

    private function movement(Connection $db, Pirep $pirep, string $participant, ?string $before, bool $relocate): string
    {
        if (!$relocate) return 'declined';
        if ($pirep->state === PirepState::PENDING) return 'pending';
        if ($pirep->state === PirepState::REJECTED) return 'rejected';
        $applied = LifecycleTables::table($db, 'oc_movement_decisions')->where([
            'pirep_id' => $pirep->id, 'participant' => $participant, 'decision' => 'applied',
        ])->exists();

        return !$applied ? 'held' : ($before === $pirep->arr_airport_id ? 'unchanged' : 'moved');
    }

    private function actor(Connection $db, string $discord, ?string $rolePolicy, bool $lock = false): User
    {
        $links = $db->table('discord_links')->useWritePdo()->where('discord_id', $discord)
            ->when($lock, fn ($query) => $query->sharedLock())->limit(2)->get(['pilot_id']);
        if ($links->count() !== 1 || $db->table('discord_links')->useWritePdo()->where('pilot_id', $links[0]->pilot_id)
            ->when($lock, fn ($query) => $query->sharedLock())->limit(2)->get(['discord_id'])->count() !== 1) {
            throw new DomainException('identity');
        }
        $actor = $this->pilot((int) $links[0]->pilot_id, lock: $lock && $rolePolicy !== null);
        if ($rolePolicy !== null) {
            $roles = array_map('trim', explode(',', (string) config('vuscg_discord_flight.'.$rolePolicy)));
            if (!$roles || array_filter($roles, fn ($id) => !self::matches($id, '/\A[1-9][0-9]{0,9}\z/'))
                || $actor->roles()->useWritePdo()->whereIn('roles.id', $roles)
                    ->when($lock, fn ($query) => $query->sharedLock())->limit(1)->get(['roles.id'])->isEmpty()) {
                throw new DomainException('unauthorized');
            }
        }
        return $actor;
    }

    private function requireSameActor(Connection $db, string $discord, ?string $rolePolicy, int $id): User
    {
        $actor = $this->actor($db, $discord, $rolePolicy, true);
        if ((int) $actor->id !== $id) throw new DomainException('identity');

        return $actor;
    }

    private function pilot(int $number, ?int $expected = null, bool $lock = false): User
    {
        $rows = User::query()->useWritePdo()->where('pilot_id', $number)
            ->when($lock, fn ($query) => $query->sharedLock())->limit(2)->get();
        $pilot = $rows->first();
        if ($rows->count() !== 1 || ($expected !== null && (int) $pilot->id !== $expected)
            || !NativePilotPolicy::allowsState((int) $pilot->state, $pilot->email_verified_at !== null)) {
            throw new DomainException('identity');
        }

        return $pilot;
    }

    private function aircraft(string $registration, ?int $expected = null): Aircraft
    {
        // Resolve on the writer, then repeat under the native tail lock. Never
        // substitute another aircraft when the exact one is busy or restricted.
        $candidates = [$registration];
        if (preg_match('/\A[0-9]{1,15}\z/', $registration)) $candidates[] = 'C'.$registration;
        if (preg_match('/\AC[0-9]+\z/', $registration)) $candidates[] = substr($registration, 1);

        foreach ($candidates as $candidate) {
            $rows = Aircraft::query()->useWritePdo()->whereRaw('UPPER(registration) = ?', [$candidate])->limit(2)->get();
            if ($rows->count() === 0) continue;
            $tail = $rows->first();
            if ($rows->count() !== 1 || strtoupper($tail->registration) !== $candidate
                || ($expected !== null && (int) $tail->id !== $expected)) throw new DomainException('aircraft');

            return $tail;
        }

        throw new DomainException('aircraft');
    }

    private function airport(string $icao): Airport
    {
        $airport = Airport::query()->useWritePdo()->whereKey($icao)->first();
        if (!$airport || $airport->id !== $icao) throw new DomainException('airport');

        return $airport;
    }

    private function receipt(Connection $db, string $operation, string $id): Builder
    {
        return $db->table(self::RECEIPTS)->useWritePdo()->where(['operation' => $operation, 'request_id' => $id]);
    }

    private function outcome(Builder $query, int $actor, string $digest): ?array
    {
        $receipt = $query->first();
        if (!$receipt) return null;
        if ((int) $receipt->user_id !== $actor || !hash_equals($receipt->digest, $digest) || $receipt->outcome === null) {
            throw new DomainException('conflict');
        }
        return json_decode($receipt->outcome, true, 8, JSON_THROW_ON_ERROR);
    }

    private static function matches(mixed $value, string $pattern): bool
    {
        return is_string($value) && preg_match($pattern, $value) === 1;
    }

    private static function optionalText(mixed $value): bool
    {
        return $value === null || (is_string($value) && mb_strlen($value) <= 500);
    }

    private function distance(Airport $dep, Airport $arr): ?float
    {
        if ($dep->lat === null || $arr->lat === null || $dep->lon === null || $arr->lon === null) return null;
        $lat = sin(deg2rad($arr->lat - $dep->lat) / 2);
        $lon = sin(deg2rad($arr->lon - $dep->lon) / 2);
        $arc = $lat ** 2 + cos(deg2rad($dep->lat)) * cos(deg2rad($arr->lat)) * $lon ** 2;

        return round(3440.065 * 2 * asin(sqrt(max(0, min(1, $arc)))), 2);
    }
}
