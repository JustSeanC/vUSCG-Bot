<?php

use App\Models\Pirep;
use App\Services\PirepService;
use Illuminate\Contracts\Console\Kernel;
use Modules\VuscgCustom\Http\Controllers\Api\PirepReviewController;
use Modules\VuscgCustom\Services\PirepDecisionGate;

[$script, $root, $mode] = $argv;
final class ReleaseCheckFailed extends RuntimeException {}

function requireRelease(bool $condition, string $message): void
{
    if (!$condition) {
        throw new ReleaseCheckFailed($message);
    }
}

try {
    chdir($root);
    requireRelease(PHP_VERSION_ID >= 80100, 'PHP 8.1 or newer is required.');
    require $root.'/vendor/autoload.php';
    $app = require $root.'/bootstrap/app.php';
    $app->make(Kernel::class)->bootstrap();
    requireRelease($app->environment() === 'production', 'Expected the installed Laravel application to use APP_ENV=production.');
    requireRelease(str_starts_with($app->version(), '10.48.'), 'The package targets the audited Laravel 10.48 release line.');
    $flags = [
        'VUSCG_QUALIFICATION_SYNC_ENABLED' => 'vuscg_qualifications.enabled',
        'VUSCG_TYPE_RATING_SYNC_ENABLED' => 'vuscg_qualifications.rating_enabled',
        'VUSCG_IP_ROLE_SYNC_ENABLED' => 'vuscg_qualifications.ip_enabled',
        'VUSCG_TRAINEE_RATING_SYNC_ENABLED' => 'vuscg_qualifications.trainee_rating_enabled',
    ];
    foreach ($flags as $variable => $key) {
        requireRelease(config($key, false) !== true && env($variable, false) !== true, "$variable must stay disabled.");
    }
    if ($mode !== 'activate') {
        requireRelease(config('vuscg_pirep_review.production_decisions_enabled', false) !== true
            && env('PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED', false) !== true,
            'Set PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED=false during file installation.');
        if ($mode === 'before') {
            exit;
        }
    }
    requireRelease(class_exists(\App\Services\PirepAfterCommit::class) && class_exists(PirepReviewController::class),
        'New PHP classes are not autoloadable. Check the installed classmap and VuscgCustom registration.');
    requireRelease(PirepService::VUSCG_REVIEW_PROTOCOL === 1 && method_exists(PirepService::class, 'review'),
        'The native concurrency service did not load.');
    requireRelease(storage_path(PirepDecisionGate::ACTIVATION_RECORD) === $root.'/storage/app/vuscg-pirep-production',
        'This installation uses a custom storage directory. Verify the activation path before continuing.');
    $connection = (new Pirep())->getConnection();
    requireRelease($connection === $app['db']->connection(), 'The PIREP and primary Laravel database connections differ.');
    $server = $connection->selectOne('SELECT VERSION() AS version, @@SESSION.foreign_key_checks AS fk', [], false);
    requireRelease(preg_match('/^5[.]7[.]44(?:-|$)/', $server->version) === 1 && (int) $server->fk === 1,
        'The PHP writer must use MySQL 5.7.44 with foreign-key checks enabled.');
    $connection->table('pireps')->useWritePdo()->limit(0)->get(['vuscg_review_revision', 'vuscg_filing_pending']);
    // Limit schema queries on large installations.
    $connection->table('vuscg_pirep_review_nonces')->useWritePdo()->limit(0)->get(['nonce', 'expires_at']);
    if ($mode === 'activate') {
        requireRelease(config('vuscg_pirep_review.production_decisions_enabled') === true,
            'The production decision flag has not been enabled in Laravel.');
        requireRelease(preg_match('/\A[a-f0-9]{64}\z/', (string) config('vuscg_pirep_review.secret')) === 1,
            'Configure the existing shared PIREP bridge secret before activation.');
        foreach (['status', 'decision'] as $action) {
            $expected = 'api/vuscgcustom/pirep-review/'.$action;
            $route = $app['router']->getRoutes()->match(\Illuminate\Http\Request::create('/'.$expected, 'POST'));
            requireRelease($route->uri() === $expected
                && $route->getActionName() === PirepReviewController::class.'@'.$action
                && in_array('throttle:30,1', $route->gatherMiddleware(), true),
                "The expected VuscgCustom route and throttle are required for $action.");
        }
        echo PirepDecisionGate::PRODUCTION_RELEASE, PHP_EOL;
    }
} catch (ReleaseCheckFailed $error) {
    fwrite(STDERR, $error->getMessage().PHP_EOL);
    exit(1);
} catch (Throwable $error) {
    fwrite(STDERR, 'phpVMS compatibility check failed. Inspect the protected site logs.'.PHP_EOL);
    exit(1);
}
