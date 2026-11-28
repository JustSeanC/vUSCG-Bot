<?php

return [
    'secret' => env('PIREP_BRIDGE_SECRET'),
    'decisions_enabled' => env('PIREP_BRIDGE_DECISIONS_ENABLED', false),
    'production_decisions_enabled' => env('PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED', false),
];
