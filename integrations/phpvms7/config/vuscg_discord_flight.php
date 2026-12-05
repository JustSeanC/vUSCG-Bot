<?php

return [
    'enabled' => env('VUSCG_DISCORD_FLIGHT_ENABLED', false),
    'manual_secret' => env('DISCORD_MANUAL_PIREP_SECRET'),
    'move_secret' => env('DISCORD_MOVE_AIRCRAFT_SECRET'),
    'relocator_role_ids' => env('VUSCG_DISCORD_RELOCATOR_ROLE_IDS', ''),
    'manual_admin_role_ids' => env('VUSCG_DISCORD_MANUAL_ADMIN_ROLE_IDS', ''),
    'manual_flight_number' => env('VUSCG_DISCORD_MANUAL_FLIGHT_NUMBER'),
];
