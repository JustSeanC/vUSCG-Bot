<?php

namespace Modules\VuscgCustom\Services;

final class PirepDecisionGate
{
    public const PRODUCTION_RELEASE = 'vuscg-pirep-production-v1';
    public const ACTIVATION_RECORD = 'app/vuscg-pirep-production';

    public static function allows(
        string $environment, mixed $enabled, mixed $protocol, mixed $productionEnabled = false, ?string $release = null
    ): bool
    {
        if ($protocol !== 1) {
            return false;
        }
        if ($environment === 'production') {
            return $productionEnabled === true && $release === self::PRODUCTION_RELEASE;
        }

        return $enabled === true && in_array($environment, ['testing', 'staging'], true);
    }
}
