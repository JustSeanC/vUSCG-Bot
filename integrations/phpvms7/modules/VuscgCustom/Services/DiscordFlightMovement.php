<?php

declare(strict_types=1);

namespace Modules\VuscgCustom\Services;

use App\Models\Enums\AircraftStatus;
use App\Models\Pirep;
use Modules\OperationsCenter\Movement\MovementGuard;

final class DiscordFlightMovement
{
    public static function allows(Pirep $pirep, string $participant, int $id, ?string $current,
        ?string $target, string $transition): bool
    {
        // Retain the filing-time choice during later native review, even with the Discord endpoint disabled.
        if ($pirep->source_name === 'Discord Manual') {
            $db = $pirep->getConnection();
            if ($db->table('vuscg_discord_flight_receipts')
                ->where(['operation' => 'manual', 'pirep_id' => $pirep->id, 'relocate' => 0])->exists()) return false;
            if ($participant === 'aircraft' && in_array($db->table('aircraft')->where('id', $id)->value('status'),
                [AircraftStatus::RETIRED, AircraftStatus::SCRAPPED, AircraftStatus::WRITTEN_OFF], true)) return false;
        }

        return MovementGuard::allows($pirep->getConnection(), $pirep->id, $participant, $id, $current, $target, $transition);
    }
}
