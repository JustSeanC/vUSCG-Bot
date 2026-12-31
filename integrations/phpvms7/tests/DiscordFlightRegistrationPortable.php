<?php

declare(strict_types=1);

// Exercise the real registration resolver without booting phpVMS, a database or Discord.
namespace App\Models {
    final class Aircraft
    {
        public static array $fleet = [];
        public static array $lookups = [];
        public function __construct(public int $id, public string $registration) {}
        public static function query(): RegistrationQuery { return new RegistrationQuery(); }
    }

    final class RegistrationQuery
    {
        private bool $writer = false;
        private string $candidate;
        private int $limit;
        private array $rows = [];

        public function useWritePdo(): self { $this->writer = true; return $this; }
        public function whereRaw(string $sql, array $bindings): self
        {
            if ($sql !== 'UPPER(registration) = ?' || count($bindings) !== 1) {
                throw new \RuntimeException('Expected a bound case-insensitive registration lookup.');
            }
            $this->candidate = $bindings[0];
            return $this;
        }
        public function limit(int $limit): self { $this->limit = $limit; return $this; }
        public function get(): self
        {
            if (!$this->writer || $this->limit !== 2) throw new \RuntimeException('Expected a bounded writer lookup.');
            Aircraft::$lookups[] = $this->candidate;
            foreach (Aircraft::$fleet as $id => $stored) {
                // A padded database match must still pass the resolver's exact comparison.
                if (rtrim(strtoupper($stored), ' ') === $this->candidate) $this->rows[] = new Aircraft($id, $stored);
                if (count($this->rows) === $this->limit) break;
            }
            return $this;
        }
        public function count(): int { return count($this->rows); }
        public function first(): ?Aircraft { return $this->rows[0] ?? null; }
    }
}

namespace {
    use App\Models\Aircraft;
    use Modules\VuscgCustom\Services\DiscordFlightCommands;

    if (PHP_SAPI !== 'cli') exit(1);
    require dirname(__DIR__).'/modules/VuscgCustom/Services/DiscordFlightCommands.php';
    $commands = (new ReflectionClass(DiscordFlightCommands::class))->newInstanceWithoutConstructor();
    $resolve = new ReflectionMethod($commands, 'aircraft');
    $cases = [
        'exact number first' => [[1 => 'C0042', 2 => '0042'], '0042', null, 2, ['0042']],
        'exact prefix first' => [[1 => '0042', 2 => 'c0042'], 'C0042', null, 2, ['C0042']],
        'add prefix' => [[1 => 'C42', 2 => 'C0042'], '0042', null, 2, ['0042', 'C0042']],
        'remove prefix' => [[1 => '42', 2 => '0042'], 'C0042', null, 2, ['C0042', '0042']],
        'zero survives' => [[1 => 'C0'], '0', null, 1, ['0', 'C0']],
        'unrelated exact' => [[1 => 'N-42'], 'N-42', null, 1, ['N-42']],
        'no letter substitution' => [[1 => 'CA42'], 'A42', null, null, ['A42']],
        'no prefix stripping on words' => [[1 => 'A42'], 'CA42', null, null, ['CA42']],
        'no numeric coercion' => [[1 => '42', 2 => 'C42'], '0042', null, null, ['0042', 'C0042']],
        'ambiguous exact' => [[1 => 'C42', 2 => 'c42', 3 => '42'], 'C42', null, null, ['C42']],
        'ambiguous alias' => [[1 => 'C42', 2 => 'c42'], '42', 1, null, ['42', 'C42']],
        'padded exact' => [[1 => '42 ', 2 => 'C42'], '42', null, null, ['42']],
        'stable under lock' => [[1 => 'C42'], '42', 1, 1, ['42', 'C42']],
        'new exact under lock' => [[1 => 'C42', 2 => '42'], '42', 1, null, ['42']],
        'replaced alias under lock' => [[2 => 'C42'], '42', 1, null, ['42', 'C42']],
    ];
    foreach ($cases as $case => [$fleet, $input, $expected, $id, $lookups]) {
        Aircraft::$fleet = $fleet;
        Aircraft::$lookups = [];
        try {
            $actual = $resolve->invoke($commands, $input, $expected)->id;
        } catch (DomainException $failure) {
            if ($failure->getMessage() !== 'aircraft') throw $failure;
            $actual = null;
        }
        if ($actual !== $id || Aircraft::$lookups !== $lookups) throw new RuntimeException("Registration case failed: $case");
    }
    echo count($cases)." offline flight registration cases passed.\n";
}
