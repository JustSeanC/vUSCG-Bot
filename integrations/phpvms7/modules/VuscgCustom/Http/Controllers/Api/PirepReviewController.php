<?php

namespace Modules\VuscgCustom\Http\Controllers\Api;

use App\Exceptions\PirepError;
use App\Models\Enums\PirepState;
use App\Models\Pirep;
use App\Services\PirepService;
use Illuminate\Database\DeadlockException;
use Illuminate\Database\QueryException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;
use JsonException;
use Modules\OperationsCenter\Access\BoundaryFailure;
use Modules\OperationsCenter\Flight\FlightGate;
use Modules\OperationsCenter\Flight\TrainingReview;
use Modules\VuscgCustom\Services\PirepDecisionGate;

class PirepReviewController
{
    private const CLOCK_WINDOW = 60;

    public function status(Request $request): JsonResponse
    {
        return $this->handle($request, false);
    }

    public function decision(Request $request): JsonResponse
    {
        return $this->handle($request, true);
    }

    private function handle(Request $request, bool $decision): JsonResponse
    {
        if (!$request->isSecure() || $request->getQueryString() !== null) {
            return response()->json(['code' => 'unauthorized'], 401);
        }
        $body = $request->getContent();
        if (strlen($body) > 1024) {
            return response()->json(['code' => 'too_large'], 413);
        }

        $timestamp = $request->header('X-VUSCG-Timestamp', '');
        $nonce = $request->header('X-VUSCG-Nonce', '');
        $signature = $request->header('X-VUSCG-Signature', '');
        $secret = config('vuscg_pirep_review.secret');
        $now = time();
        if (!is_string($secret) || !preg_match('/\A[a-f0-9]{64}\z/', $secret)
            || !preg_match('/\A[0-9]{10}\z/', $timestamp)
            || abs($now - (int) $timestamp) > self::CLOCK_WINDOW
            || !preg_match('/\A[a-f0-9]{32}\z/', $nonce)
            || !preg_match('/\A[a-f0-9]{64}\z/', $signature)) {
            return response()->json(['code' => 'unauthorized'], 401);
        }

        $signed = implode("\n", [$request->method(), $request->getBaseUrl().$request->getPathInfo(),
            $timestamp, $nonce, $body]);
        if (!hash_equals(hash_hmac('sha256', $signed, $secret), $signature)) {
            return response()->json(['code' => 'unauthorized'], 401);
        }

        $connection = (new Pirep())->getConnection();
        $reserved = $connection->table('vuscg_pirep_review_nonces')->insertOrIgnore([
            'nonce' => $nonce,
            'expires_at' => (int) $timestamp + self::CLOCK_WINDOW,
        ]);
        if ($reserved !== 1) {
            return response()->json(['code' => 'replay'], 401);
        }

        try {
            $payload = json_decode($body, true, 8, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return response()->json(['code' => 'invalid'], 422);
        }

        $id = $payload['pirep_id'] ?? null;
        if (!is_string($id) || !preg_match('/\A[A-Za-z0-9_-]{1,64}\z/', $id)) {
            return response()->json(['code' => 'invalid'], 422);
        }

        if (!$decision) {
            if (count($payload) !== 1) {
                return $this->result('invalid', $id, null, 422);
            }
            $pirep = Pirep::query()->useWritePdo()->whereKey($id)->first();
            if (!$pirep || $pirep->getKey() !== $id) {
                return $this->result('not_found', $id, null, 404);
            }
            if (!is_int($pirep->state)) {
                return $this->result('disabled', $id, null, 503);
            }
            $revision = $this->revision($pirep);
            $review = null;
            if ($pirep->state === PirepState::PENDING && $revision !== null) {
                // Optional read-only advice. Never infer training from the fact of review.
                $review = 'unknown';
                if (is_callable([TrainingReview::class, 'discordReview'])) {
                    try {
                        $review = TrainingReview::discordReview($connection, (int) $pirep->user_id, $id);
                    } catch (\Throwable) {
                        // A failed projection cannot prevent status recovery after a lost decision.
                    }
                }
            }
            $training = null;
            if ($revision !== null && ($review === 'managed_review' || in_array($pirep->state, [2, 6], true))
                && is_callable([TrainingReview::class, 'discordTraining'])) {
                try {
                    $card = TrainingReview::discordTraining($connection, (int) $pirep->user_id, $id, $revision);
                    // Even an expanded app projection cannot export comments, URLs, grades or instructor identity.
                    if (is_array($card) && self::label($card['program'] ?? null) && self::label($card['lesson'] ?? null)
                        && in_array($card['recording'] ?? null, ['not_required', 'required', 'available', 'unavailable'], true)
                        && in_array($card['evaluation'] ?? null, ['pending', 'recorded'], true)) {
                        $training = ['user_id' => (string) $pirep->user_id, 'program' => $card['program'],
                            'lesson' => $card['lesson'], 'recording' => $card['recording'], 'evaluation' => $card['evaluation']];
                        // Older cards have only a display label. Never use it to select a program.
                        if (in_array($card['program_id'] ?? null, ['rw', 'fw', 'dlq', 'hitron', 'blackjack', 'mq9', 'vip'], true)) {
                            $training['program_id'] = $card['program_id'];
                        }
                    }
                } catch (\Throwable) {
                    // Status recovery must remain available without a valid training card.
                }
            }
            return $this->result('status', $id, $pirep->state, 200, $revision, $review, $training);
        }

        $action = $payload['action'] ?? null;
        $revision = $payload['revision'] ?? null;
        $reviewer = $payload['reviewer'] ?? null;
        $discordId = $reviewer['discord_id'] ?? null;
        $pilotNumber = $reviewer['pilot_number'] ?? null;
        if (count($payload) !== 4 || !$this->validRevision($revision) || !in_array($action, ['approve', 'reject'], true)
            || !is_array($reviewer) || count($reviewer) !== 2 || !array_key_exists('pilot_number', $reviewer)
            || !is_string($discordId) || !preg_match('/\A[0-9]{17,20}\z/', $discordId)
            || ($pilotNumber !== null && (!is_string($pilotNumber) || !preg_match('/\AC[0-9]{1,15}\z/', $pilotNumber)))) {
            return $this->result('invalid', $id, null, 422);
        }

        $environment = app()->environment();
        $productionEnabled = config('vuscg_pirep_review.production_decisions_enabled', false);
        $release = null;
        if ($environment === 'production' && $productionEnabled === true) {
            $record = @file_get_contents(storage_path(PirepDecisionGate::ACTIVATION_RECORD), false, null, 0, 128);
            $release = is_string($record) ? trim($record) : null;
        }
        $protocol = PirepService::class.'::VUSCG_REVIEW_PROTOCOL';
        if (!PirepDecisionGate::allows($environment, config('vuscg_pirep_review.decisions_enabled'),
            defined($protocol) ? constant($protocol) : null, $productionEnabled, $release)) {
            return $this->result('disabled', $id, null, 503);
        }

        $target = $action === 'approve' ? PirepState::ACCEPTED : PirepState::REJECTED;
        if ($target === PirepState::ACCEPTED && class_exists(FlightGate::class) && FlightGate::enabled()
            && (!defined(PirepService::class.'::VUSCG_TRAINING_REVIEW_PROTOCOL')
                || constant(PirepService::class.'::VUSCG_TRAINING_REVIEW_PROTOCOL') !== 1)) {
            return $this->result('disabled', $id, null, 503);
        }
        $ownsTransaction = $connection->transactionLevel() === 0;
        try {
            $service = app(PirepService::class);
            // The explicit revision allows native reversals. Keep the pending-only check
            // under the same root native lock as the revision-aware accounting call.
            [$pirep, $code, $status] = $service->withLockedPirep($id,
                function (?Pirep $locked) use ($service, $id, $target, $revision): array {
                    if (!$locked) {
                        return [null, 'not_found', 404];
                    }
                    if ($locked->state !== PirepState::PENDING) {
                        return [$locked, 'not_pending', 409];
                    }
                    if ($this->revision($locked) !== $revision) {
                        return [$locked, 'stale', 409];
                    }

                    try {
                        [$pirep, $changed] = $service->review($id, $target, $revision);
                    } catch (BoundaryFailure $error) {
                        return match ($error->problemCode) {
                            'TRAINING_RECORD_REQUIRED' => [$locked, 'training_record_required', 409],
                            'LEGACY_TRAINING_HOLD' => [$locked, 'native_review', 409],
                            default => throw $error,
                        };
                    } catch (PirepError) {
                        return [$locked, 'native_review', 409];
                    }

                    if (!$changed) {
                        return [$pirep, 'busy', 503];
                    }
                    if ($pirep->state !== $target) {
                        throw new \RuntimeException('Native PIREP service returned an unexpected state.');
                    }
                    return [$pirep, 'changed', 200];
                }, false);
        } catch (QueryException|DeadlockException $error) {
            $cause = $error instanceof DeadlockException ? $error->getPrevious() : $error;
            // Let an enclosing transaction unwind instead of allowing it to commit after a lock failure.
            if (!$ownsTransaction || !$cause instanceof QueryException
                || !in_array((int) ($cause->errorInfo[1] ?? 0), [1205, 1213], true)) {
                throw $error;
            }
            return $this->result('busy', $id, null, 503);
        }
        $state = $pirep?->state;
        if ($code === 'changed') {
            Log::info('vUSCG PIREP review committed', [
                'pirep_id' => $id, 'state' => $state, 'discord_id' => $discordId, 'pilot_number' => $pilotNumber,
            ]);
        }
        return $this->result($code, $id, $state, $status, $pirep ? $this->revision($pirep) : null);
    }

    private function validRevision(mixed $revision): bool
    {
        return is_string($revision) && preg_match('/\A(?:legacy|[a-f0-9]{32})\z/', $revision) === 1;
    }

    private function revision(Pirep $pirep): ?string
    {
        if (!method_exists(PirepService::class, 'reviewRevision')
            || !array_key_exists('vuscg_review_revision', $pirep->getAttributes())) {
            return null;
        }

        $revision = PirepService::reviewRevision($pirep);
        return $this->validRevision($revision) ? $revision : null;
    }

    private static function label(mixed $value): bool
    {
        return is_string($value) && trim($value) !== '' && strlen($value) <= 320 && preg_match('/\p{C}/u', $value) === 0;
    }

    private function result(string $code, string $id, ?int $state, int $status = 200, ?string $revision = null,
        ?string $review = null, ?array $training = null): JsonResponse
    {
        $result = ['code' => $code, 'pirep_id' => $id, 'state' => $state];
        if ($revision !== null) {
            $result['revision'] = $revision;
        }

        if ($review !== null) {
            $result['review'] = in_array($review, [
                'ordinary', 'manual', 'manual_rank', 'acars_rank', 'source', 'evaluation_required',
                'evaluation_recorded', 'managed_review', 'qualification_discrepancy', 'revoked',
            ], true) ? $review : 'unknown';
        }
        if ($training !== null) {
            $result['training'] = $training;
        }

        return response()->json($result, $status);
    }
}
