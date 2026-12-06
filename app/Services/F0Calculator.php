<?php

namespace App\Services;

use Carbon\Carbon;

/**
 * Perhitungan F0 sterilisasi retort sesuai docs/F0_CALCULATION_FORMULA.md:
 *  - Metode Integrasi Trapezoidal Rule: ((L_{i-1} + L_i) / 2) * (dt_i / 60)
 *  - Delta waktu aktual (dt_i) dari timestamp berurutan (ascending)
 *  - Guard: n < 2 -> 0.00; dt <= 0 -> skip; dt > maxGapSeconds (120s) -> skip
 *  - Guard sensor error: 31000 (OPEN), 30000 (HHHH), -30000 (LLLL) -> L = 0
 *  - Batas letalitas: T < threshold (100°C) -> L = 0
 */
class F0Calculator
{
    public const TREF = 121.1;
    public const Z = 10.0;
    public const THRESHOLD = 100.0;
    public const MAX_GAP_SECONDS = 120.0;

    private const SENSOR_FAULTS = [31000, 30000, -30000];

    public static function fromLogs(
        array $logs,
        float $tRef = self::TREF,
        float $z = self::Z,
        float $threshold = self::THRESHOLD,
        float $maxGapSeconds = self::MAX_GAP_SECONDS,
    ): float {
        if (count($logs) < 2) {
            return 0.0;
        }

        $points = [];
        $fallbackSeq = 0;

        foreach ($logs as $log) {
            if (! is_array($log)) {
                continue;
            }

            $rawPv = (float) ($log['pv'] ?? $log['actual'] ?? 0);
            $rawInt = (int) round($rawPv);

            // Tolak kode error sensor Autonics TN agar tidak menghasilkan INF / PASS palsu
            $isFault = in_array($rawInt, self::SENSOR_FAULTS, true);
            $temp = null;
            if (! $isFault) {
                $dp = max(0, min(3, (int) ($log['decimal_point'] ?? 0)));
                $pv = $dp > 0 ? $rawPv / (10 ** $dp) : $rawPv;
                if ($pv > 300.0) {
                    $pv /= 10.0;
                }
                if (is_finite($pv) && $pv > -250.0 && $pv < 500.0) {
                    $temp = $pv;
                }
            }

            $tsRaw = $log['created_at'] ?? $log['recorded_at'] ?? $log['timestamp'] ?? null;
            $tsSec = null;
            if ($tsRaw !== null && $tsRaw !== '') {
                try {
                    $tsSec = (float) Carbon::parse((string) $tsRaw)->getPreciseTimestamp(3) / 1000.0;
                } catch (\Throwable) {
                    $tsSec = null;
                }
            }
            if ($tsSec === null) {
                $tsSec = (float) $fallbackSeq;
            }
            $fallbackSeq++;

            $lethality = ($temp !== null && $temp >= $threshold)
                ? (10 ** (($temp - $tRef) / $z))
                : 0.0;

            $points[] = [
                'ts' => $tsSec,
                'L' => $lethality,
            ];
        }

        if (count($points) < 2) {
            return 0.0;
        }

        usort($points, static fn (array $a, array $b): int => $a['ts'] <=> $b['ts']);

        $f0 = 0.0;
        $n = count($points);
        for ($i = 1; $i < $n; $i++) {
            $dtSec = $points[$i]['ts'] - $points[$i - 1]['ts'];
            if ($dtSec <= 0.0 || $dtSec > $maxGapSeconds) {
                continue;
            }
            $avgL = ($points[$i - 1]['L'] + $points[$i]['L']) / 2.0;
            $f0 += $avgL * ($dtSec / 60.0);
        }

        return round($f0, 2);
    }
}
