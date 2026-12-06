<?php

namespace App\Services;

use App\Models\TnController;
use App\Models\TnReading;
use Illuminate\Support\Carbon;

class TnGapInterpolator
{
    /** Minimal selisih waktu (detik) sebelum dianggap benar-benar ada detik yang hilang (mencegah jitter normal ~1.0-1.4s). */
    public const MIN_GAP_FLOAT_SECONDS = 1.8;

    /** Batas jumlah detik hilang yang boleh diisi interpolasi linear (1..3 detik hilang). */
    public const MIN_MISSING_SECONDS = 1;
    public const MAX_MISSING_SECONDS = 3;

    /** Nilai sentinel sensor fault TN Autonics (OPEN=31000, HHHH=30000, LLLL=-30000). */
    public const SENSOR_FAULT_SENTINELS = [31000, 30000, -30000];

    /**
     * Mengisi data log yang hilang akibat putus singkat (1–3 detik hilang) menggunakan
     * interpolasi linear antara data terakhir sebelum putus ($prev) dan data pertama
     * setelah tersambung kembali ($nextAttributes).
     *
     * Aturan pengaman:
     *  - Tidak menginterpolasi jika gap > 3 detik hilang (atau < 1.8s jitter normal).
     *  - Tidak menginterpolasi apabila alarm aktif pada data sebelum putus ATAU data baru (alarm_bits != 0).
     *  - Tidak menginterpolasi jika PV mengandung sensor fault (31000/30000/-30000) atau decimal_point berubah.
     *
     * @param  array<string, mixed>  $nextAttributes
     * @return array<int, TnReading> Daftar baris interpolasi yang dibuat (urutan kronologis).
     */
    public static function fillGapIfNeeded(?TnReading $prev, array $nextAttributes, Carbon $now): array
    {
        if (!$prev || !$prev->created_at) {
            return [];
        }

        $diffSecondsFloat = $prev->created_at->diffInMilliseconds($now, false) / 1000.0;
        if ($diffSecondsFloat < self::MIN_GAP_FLOAT_SECONDS) {
            return [];
        }

        $gapSeconds = (int) round($diffSecondsFloat);
        $missingSeconds = $gapSeconds - 1;
        if ($missingSeconds < self::MIN_MISSING_SECONDS || $missingSeconds > self::MAX_MISSING_SECONDS) {
            return [];
        }

        // Guard alarm: apabila data terhenti karena alarm menyala (sebelum atau sesudah gap), jangan interpolasi.
        $prevAlarmBits = (int) ($prev->alarm_bits ?? 0);
        $nextAlarmBits = (int) ($nextAttributes['alarm_bits'] ?? 0);
        if ($prevAlarmBits !== 0 || $nextAlarmBits !== 0) {
            return [];
        }

        // Guard sensor fault & perubahan decimal point
        $prevPv = (int) $prev->pv;
        $nextPv = (int) round((float) ($nextAttributes['pv'] ?? 0));
        if (
            in_array($prevPv, self::SENSOR_FAULT_SENTINELS, true) ||
            in_array($nextPv, self::SENSOR_FAULT_SENTINELS, true)
        ) {
            return [];
        }

        $prevDp = (int) ($prev->decimal_point ?? 0);
        $nextDp = (int) ($nextAttributes['decimal_point'] ?? $prevDp);
        if ($prevDp !== $nextDp) {
            return [];
        }

        $prevSv = (int) $prev->sv;
        $nextSv = (int) round((float) ($nextAttributes['sv'] ?? $prevSv));
        $prevHeatingMv = (int) $prev->heating_mv;
        $nextHeatingMv = (int) round((float) ($nextAttributes['heating_mv'] ?? $prevHeatingMv));
        $prevCoolingMv = (int) $prev->cooling_mv;
        $nextCoolingMv = (int) round((float) ($nextAttributes['cooling_mv'] ?? $prevCoolingMv));
        $prevCt1 = (int) ($prev->ct1_current ?? 0);
        $nextCt1 = (int) round((float) ($nextAttributes['ct1_current'] ?? $prevCt1));
        $prevCt2 = (int) ($prev->ct2_current ?? 0);
        $nextCt2 = (int) round((float) ($nextAttributes['ct2_current'] ?? $prevCt2));
        $prevProcTime = (int) ($prev->process_time ?? 0);
        $nextProcTime = (int) ($nextAttributes['process_time'] ?? $prevProcTime);
        $prevRestTime = (int) ($prev->rest_time ?? 0);
        $nextRestTime = (int) ($nextAttributes['rest_time'] ?? $prevRestTime);

        $lerpInt = static fn (int $a, int $b, float $ratio): int => (int) round($a + ($b - $a) * $ratio);

        $created = [];
        for ($step = 1; $step <= $missingSeconds; $step++) {
            $ratio = $step / ($missingSeconds + 1);
            $created[] = TnReading::create([
                'tn_controller_id' => $prev->tn_controller_id,
                'pv' => $lerpInt($prevPv, $nextPv, $ratio),
                'decimal_point' => $prevDp,
                'sv' => $lerpInt($prevSv, $nextSv, $ratio),
                'heating_mv' => $lerpInt($prevHeatingMv, $nextHeatingMv, $ratio),
                'cooling_mv' => $lerpInt($prevCoolingMv, $nextCoolingMv, $ratio),
                'run_status' => (bool) $prev->run_status,
                'auto_manual' => (bool) $prev->auto_manual,
                'out1_active' => (bool) $prev->out1_active,
                'out2_active' => (bool) $prev->out2_active,
                'at_running' => (bool) $prev->at_running,
                'alarm_bits' => 0,
                'event_bits' => (int) ($prev->event_bits ?? 0),
                'ct1_current' => $lerpInt($prevCt1, $nextCt1, $ratio),
                'ct2_current' => $lerpInt($prevCt2, $nextCt2, $ratio),
                'pattern_current' => (int) ($prev->pattern_current ?? 0),
                'step_current' => (int) ($prev->step_current ?? 0),
                'process_time' => $lerpInt($prevProcTime, $nextProcTime, $ratio),
                'rest_time' => $lerpInt($prevRestTime, $nextRestTime, $ratio),
                'created_at' => $prev->created_at->copy()->addSeconds($step),
            ]);
        }

        return $created;
    }

    /**
     * Pastikan hanya ada 1 baris TnReading dalam 1 detik untuk controller yang sama.
     * Jika sudah ada baris pada detik yang sama, ubah/timpa dengan data & timestamp terbaru
     * (dan bersihkan baris duplikat lain pada detik itu bila ada).
     * Jika belum ada baris pada detik tersebut, jalankan interpolasi gap 1–3 detik (bila memenuhi syarat)
     * lalu simpan baris baru.
     *
     * @param  array<string, mixed>  $nextAttributes
     */
    public static function upsertReadingForSecond(TnController $tn, array $nextAttributes, Carbon $now): TnReading
    {
        $secondStart = $now->copy()->startOfSecond();
        $secondEnd = $now->copy()->endOfSecond();

        $sameSecondRows = TnReading::where('tn_controller_id', $tn->id)
            ->where('created_at', '>=', $secondStart)
            ->where('created_at', '<=', $secondEnd)
            ->orderBy('id')
            ->get();

        if ($sameSecondRows->isNotEmpty()) {
            /** @var TnReading $latest */
            $latest = $sameSecondRows->last();
            if ($sameSecondRows->count() > 1) {
                $olderIds = $sameSecondRows->slice(0, -1)->pluck('id')->all();
                TnReading::whereIn('id', $olderIds)->delete();
            }
            $latest->fill($nextAttributes);
            $latest->created_at = $now;
            $latest->save();

            return $latest;
        }

        $prev = $tn->readings()->latest('id')->first();
        self::fillGapIfNeeded($prev, $nextAttributes, $now);

        return TnReading::create($nextAttributes);
    }

    /**
     * Deduplikasi daftar log/reading agar hanya ada 1 data per detik (Y-m-d H:i:s).
     * Bila terdapat beberapa entri pada detik yang sama, gunakan data dengan timestamp terbaru.
     *
     * @param  array<int, array<string, mixed>>  $logs
     * @return array<int, array<string, mixed>>
     */
    public static function deduplicateLogsBySecond(array $logs): array
    {
        if (count($logs) <= 1) {
            return array_values($logs);
        }

        $indexed = [];
        foreach (array_values($logs) as $idx => $item) {
            $rawTs = $item['created_at'] ?? $item['timestamp'] ?? null;
            $ms = null;
            if ($rawTs !== null && $rawTs !== '') {
                try {
                    $ms = (int) round(Carbon::parse($rawTs)->getTimestampMs());
                } catch (\Throwable) {
                    $ms = null;
                }
            }
            $indexed[] = ['item' => $item, 'ms' => $ms, 'idx' => $idx];
        }

        usort($indexed, static function (array $a, array $b): int {
            if ($a['ms'] !== null && $b['ms'] !== null && $a['ms'] !== $b['ms']) {
                return $a['ms'] <=> $b['ms'];
            }
            return $a['idx'] <=> $b['idx'];
        });

        $bySecond = [];
        $withoutTs = [];
        foreach ($indexed as $entry) {
            if ($entry['ms'] === null) {
                $withoutTs[] = $entry['item'];
                continue;
            }
            $secondKey = intdiv($entry['ms'], 1000);
            // Karena sudah terurut kronologis (timestamp naik, lalu urutan masuk),
            // penimpaan otomatis mempertahankan data dengan timestamp terbaru pada detik tersebut.
            $bySecond[$secondKey] = $entry['item'];
        }

        ksort($bySecond);

        return array_merge(array_values($bySecond), $withoutTs);
    }
}
