<?php

use Modules\VuscgCustom\Services\PirepDecisionGate as Gate;

require dirname(__DIR__).'/modules/VuscgCustom/Services/PirepDecisionGate.php';

foreach ([
    [true, 'production', 1, false],
    [true, 'local', 1, false],
    [true, 'staging', 1, true],
    [true, 'testing', 1, true],
    [true, 'staging', null, false],
    [true, 'staging', 2, false],
    ['true', 'staging', 1, false],
    [false, 'staging', 1, false],
    [null, 'testing', 1, false],
] as [$flag, $environment, $protocol, $expected]) {
    if (Gate::allows($environment, $flag, $protocol) !== $expected) {
        throw new RuntimeException('PIREP decision gate regression.');
    }
}

foreach ([
    [true, null, 1, false],
    [true, 'another-release', 1, false],
    [true, Gate::PRODUCTION_RELEASE, 2, false],
    [false, Gate::PRODUCTION_RELEASE, 1, false],
    ['true', Gate::PRODUCTION_RELEASE, 1, false],
    [true, Gate::PRODUCTION_RELEASE, 1, true],
] as [$flag, $release, $protocol, $expected]) {
    if (Gate::allows('production', false, $protocol, $flag, $release) !== $expected) {
        throw new RuntimeException('PIREP production decision gate regression.');
    }
}

echo "PIREP production decisions require the production flag, native protocol and activation record.\n";
