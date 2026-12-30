<?php

declare(strict_types=1);

// Exercise the installed controller's real signed read path, with an in-memory
// request/connection and a controlled policy result. No environment or DB needed.
namespace Illuminate\Http {
    final class Request
    {
        public function __construct(public string $body, public array $headers) {}
        public function isSecure(): bool { return true; }
        public function getQueryString(): ?string { return null; }
        public function getContent(): string { return $this->body; }
        public function header(string $name, string $default): string { return $this->headers[$name] ?? $default; }
        public function method(): string { return 'POST'; }
        public function getBaseUrl(): string { return ''; }
        public function getPathInfo(): string { return '/api/vuscgcustom/pirep-review/status'; }
    }

    final class JsonResponse
    {
        public function __construct(public array $data, public int $status) {}
    }
}

namespace App\Models\Enums {
    final class PirepState { public const PENDING = 1; }
}

namespace App\Models {
    final class Pirep
    {
        public static int $current = 1;
        public int $state;
        public int $user_id = 77;
        private static array $seen = [];
        public function __construct() { $this->state = self::$current; }
        public function getConnection(): self { return $this; }
        public function table(string $table): self {
            if ($table !== 'vuscg_pirep_review_nonces') throw new \RuntimeException('Unexpected table');
            return $this;
        }
        public function insertOrIgnore(array $nonce): int {
            if (isset(self::$seen[$nonce['nonce']])) return 0;
            return self::$seen[$nonce['nonce']] = 1;
        }
        public static function query(): self { return new self(); }
        public function useWritePdo(): self { return $this; }
        public function whereKey(string $id): self { return $this; }
        public function first(): self { return $this; }
        public function getKey(): string { return 'Synthetic-01'; }
        public function getAttributes(): array { return ['vuscg_review_revision' => null]; }
    }
}

namespace App\Services {
    final class PirepService
    {
        public static function reviewRevision(\App\Models\Pirep $report): string { return 'legacy'; }
    }
}

namespace Modules\OperationsCenter\Flight {
    final class TrainingReview
    {
        public static string $reason;
        public static ?array $training = null;
        public static function discordTraining(\App\Models\Pirep $connection, int $pilot, string $id, string $revision): ?array {
            if ($pilot !== 77 || $id !== 'Synthetic-01' || $revision !== 'legacy') throw new \RuntimeException('Different report.');
            return self::$training;
        }
        public static int $reads = 0;
        public static function discordReview(\App\Models\Pirep $connection, int $pilot, string $id): string {
            ++self::$reads;
            if ($pilot !== 77 || $id !== 'Synthetic-01' || self::$reason === 'failure') {
                throw new \RuntimeException('Private details must never enter the response.');
            }
            return self::$reason;
        }
    }
}

namespace {
    use App\Models\Pirep;
    use Illuminate\Http\JsonResponse;
    use Illuminate\Http\Request;
    use Modules\OperationsCenter\Flight\TrainingReview;
    use Modules\VuscgCustom\Http\Controllers\Api\PirepReviewController;

    if (PHP_SAPI !== 'cli') exit(1);
    require dirname(__DIR__).'/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php';

    function config(string $key): string {
        if ($key !== 'vuscg_pirep_review.secret') throw new RuntimeException('Unexpected setting.');
        return str_repeat('1', 64);
    }
    function response(): object {
        return new class {
            public function json(array $data, int $status): JsonResponse { return new JsonResponse($data, $status); }
        };
    }
    function check(bool $condition): void {
        if (!$condition) throw new RuntimeException('Signed review response mismatch');
    }
    function signed(): Request {
        $request = new Request('{"pirep_id":"Synthetic-01"}', []);
        $time = (string) time();
        $nonce = bin2hex(random_bytes(16));
        $canonical = implode("\n", ['POST', $request->getPathInfo(), $time, $nonce, $request->body]);
        $request->headers = ['X-VUSCG-Timestamp' => $time, 'X-VUSCG-Nonce' => $nonce,
            'X-VUSCG-Signature' => hash_hmac('sha256', $canonical, config('vuscg_pirep_review.secret'))];
        return $request;
    }

    $controller = new PirepReviewController();
    $shape = ['code' => 'status', 'pirep_id' => 'Synthetic-01', 'state' => 1, 'revision' => 'legacy'];
    foreach (['ordinary', 'manual', 'manual_rank', 'acars_rank', 'source', 'evaluation_required', 'evaluation_recorded',
        'qualification_discrepancy', 'revoked', 'managed_review', 'unknown', 'failure', 'private-raw-text'] as $reason) {
        TrainingReview::$reason = $reason;
        $request = signed();
        $reply = $controller->status($request);
        check($reply->status === 200 && $reply->data === $shape + ['review' => in_array($reason, ['failure', 'private-raw-text'], true) ? 'unknown' : $reason]);
        check($controller->status($request)->status === 401);
    }
    $wrong = signed();
    $wrong->body = '{"pirep_id":"Synthetic-02"}';
    check($controller->status($wrong)->status === 401);
    foreach ([2, 4, 6, 7] as $state) {
        Pirep::$current = $state;
        $shape['state'] = $state;
        check($controller->status(signed())->data === $shape);
    }
    check(TrainingReview::$reads === 13);
    $card = ['program' => 'Test course', 'lesson' => '2.3 Test exercise', 'recording' => 'not_required', 'evaluation' => 'pending'];
    TrainingReview::$training = $card + ['comments' => 'Private', 'url' => 'private recording'];
    Pirep::$current = $shape['state'] = 1;
    TrainingReview::$reason = 'ordinary';
    check($controller->status(signed())->data === $shape + ['review' => 'ordinary']);
    TrainingReview::$reason = 'managed_review';
    $expected = ['user_id' => '77'] + $card;
    check($controller->status(signed())->data === $shape + ['review' => 'managed_review', 'training' => $expected]);
    foreach (['rw', 'fw', 'dlq', 'hitron', 'blackjack', 'mq9', 'vip'] as $program) {
        TrainingReview::$training = $card + ['program_id' => $program, 'comments' => 'Private', 'url' => 'private recording'];
        check($controller->status(signed())->data === $shape + ['review' => 'managed_review',
            'training' => $expected + ['program_id' => $program]]);
    }
    foreach ([null, false, 1, ['rw'], 'RW', 'rw ', 'stage-zero', 'unknown'] as $invalid) {
        TrainingReview::$training = ['program' => 'Rotary Wing', 'program_id' => $invalid] + $card;
        check($controller->status(signed())->data === $shape + ['review' => 'managed_review',
            'training' => array_replace($expected, ['program' => 'Rotary Wing'])]);
    }
    foreach (['lesson' => "\n", 'recording' => 'bad', 'evaluation' => 'details'] as $key => $value) {
        TrainingReview::$training = [$key => $value] + $card;
        check($controller->status(signed())->data === $shape + ['review' => 'managed_review']);
    }
    TrainingReview::$training = ['evaluation' => 'recorded'] + $card;
    foreach ([2, 6] as $state) {
        Pirep::$current = $shape['state'] = $state;
        check($controller->status(signed())->data === $shape + ['training' => array_replace($expected, ['evaluation' => 'recorded'])]);
    }
    echo "PASS signed pending and resolved reads, optional program ID, private field allowlist, replay and request mismatch. No live service.\n";
}
