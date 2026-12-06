<?php

declare(strict_types=1);

namespace Modules\VuscgCustom\Http\Controllers\Api;

use App\Models\Pirep;
use App\Services\PirepService;
use Illuminate\Database\QueryException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;
use Modules\OperationsCenter\Access\BoundaryFailure;
use Modules\OperationsCenter\Movement\MovementGuard;
use Modules\VuscgCustom\Services\DiscordFlightCommands;
use Throwable;

final class DiscordFlightController
{
    public function manual(Request $request): JsonResponse
    {
        return $this->handle($request, 'manual', false);
    }

    public function manualStatus(Request $request): JsonResponse
    {
        return $this->handle($request, 'manual', true);
    }

    public function move(Request $request): JsonResponse
    {
        return $this->handle($request, 'move', false);
    }

    public function moveStatus(Request $request): JsonResponse
    {
        return $this->handle($request, 'move', true);
    }

    public function location(Request $request): JsonResponse
    {
        return $this->handle($request, 'location', false);
    }

    private function handle(Request $request, string $operation, bool $status): JsonResponse
    {
        $body = $request->getContent();
        $section = $operation === 'move' ? 'move' : 'manual';
        $key = config('vuscg_discord_flight.'.$section.'_secret');
        $other = config('vuscg_discord_flight.'.($section === 'manual' ? 'move' : 'manual').'_secret');
        $timestamp = $request->header('X-VUSCG-Timestamp', '');
        $nonce = $request->header('X-VUSCG-Nonce', '');
        $signature = $request->header('X-VUSCG-Signature', '');
        $signed = implode("\n", ['POST', $request->getBaseUrl().$request->getPathInfo(), $timestamp, $nonce, $body]);
        if ($request->method() !== 'POST' || !$request->isSecure() || $request->getQueryString() !== null || strlen($body) > 8192
            || !is_string($key) || !preg_match('/\A[a-f0-9]{64}\z/', $key) || $key === $other || $key === config('vuscg_pirep_review.secret')
            || !preg_match('/\A[0-9]{10}\z/', $timestamp) || abs(time() - (int) $timestamp) > 60
            || !preg_match('/\A[a-f0-9]{32}\z/', $nonce) || !preg_match('/\A[a-f0-9]{64}\z/', $signature)
            || !hash_equals(hash_hmac('sha256', $signed, $key), $signature)) {
            return $this->reply('unauthorized', null, 401);
        }

        $input = json_decode($body, true, 8);
        $id = $input['request_id'] ?? null;
        if (!is_array($input) || !DiscordFlightCommands::valid($operation, $input)) {
            return $this->reply('invalid', is_string($id) && preg_match('/\A[0-9]{17,20}\z/', $id) ? $id : null, 422);
        }

        try {
            if (config('vuscg_discord_flight.enabled') !== true
                || !defined(PirepService::class.'::VUSCG_DISCORD_FLIGHT_PROTOCOL')
                || PirepService::VUSCG_DISCORD_FLIGHT_PROTOCOL !== 1
                || !class_exists(MovementGuard::class) || !MovementGuard::enabled()) {
                return $this->reply('disabled', $id, 503);
            }
            $db = (new Pirep())->getConnection();
            if ($db->transactionLevel() !== 0) return $this->reply('unavailable', $id, 503);
            if ($db->table('vuscg_pirep_review_nonces')->insertOrIgnore([
                'nonce' => $nonce, 'expires_at' => (int) $timestamp + 60,
            ]) !== 1) return $this->reply('unauthorized', $id, 401);

            $commands = app(DiscordFlightCommands::class);
            if ($operation === 'location') {
                return $this->reply('observed', $id, 200, $commands->locations($input));
            }
            $result = $commands->run($operation, $input, hash('sha256', $body), $status);
            return $result === null ? $this->reply('not_found', $id, 404) : $this->reply('committed', $id, 200, $result);
        } catch (BoundaryFailure $failure) {
            [$code, $http] = match ($failure->problemCode) {
                'LEGACY_DENIED' => ['identity', 403],
                'LEGACY_DISABLED' => ['disabled', 503],
                'LEGACY_INVALID' => ['invalid', 422],
                'LEGACY_CONFLICT' => ['conflict', 409],
                'LEGACY_TRAINING_HOLD' => ['policy', 409],
                default => ['unavailable', 503],
            };
            return $this->reply($code, $id, $http, reason: $failure->reason, reference: $failure->reference());
        } catch (\DomainException $failure) {
            return match ($failure->getMessage()) {
                'identity', 'unauthorized' => $this->reply($failure->getMessage(), $id, 403),
                'aircraft', 'airport', 'policy', 'duplicate', 'conflict' => $this->reply($failure->getMessage(), $id, 409),
                default => $this->reply('unavailable', $id, 503),
            };
        } catch (Throwable $failure) {
            $cause = $failure instanceof QueryException ? $failure : $failure->getPrevious();
            if ($cause instanceof QueryException && in_array((int) ($cause->errorInfo[1] ?? 0), [1062, 1205, 1213], true)) {
                return $this->reply('conflict', $id, 409);
            }
            // An unknown result must be reconciled using the signed status route.
            Log::warning('Discord flight command failed', ['operation' => $operation, 'request_id' => $id, 'category' => get_class($failure)]);
            return $this->reply('unknown', $id, 503);
        }
    }

    private function reply(string $code, ?string $id, int $status, ?array $outcome = null,
        ?string $reason = null, ?string $reference = null): JsonResponse
    {
        return response()->json(['code' => $code, 'request_id' => $id, 'outcome' => $outcome]
            + ($reason === null ? [] : ['reason' => $reason])
            + ($reference === null ? [] : ['correlationId' => $reference]), $status)
            ->header('Cache-Control', 'no-store');
    }
}
