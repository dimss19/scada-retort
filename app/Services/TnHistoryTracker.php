<?php

namespace App\Services;

use App\Models\TnController;
use App\Models\TnProcessHistory;
use App\Models\TnReading;
use Carbon\Carbon;
use Illuminate\Support\Facades\Cache;

/**
 * Pelacakan history proses otomatis — dipakai DUA jalur data:
 *  - PollTnControllers (poller Modbus di server)
 *  - TnMonitorController::ingestReading (logging per detik dari browser/USB)
 *
 * Aturan (sama untuk kedua jalur):
 *  - heating_mv > 0 dan belum ada history aktif  -> buka history baru.
 *  - heating_mv == 0 dan ada history aktif       -> tutup: isi end_time +
 *    snapshot seluruh reading dalam rentang tsb, lalu lepas kunci cache.
 *  - heating_mv == 0 dan tidak ada history aktif -> standby (tidak disimpan ke tn_readings).
 */
class TnHistoryTracker
{
    public static function cacheKey(int $controllerId): string
    {
        return "tn_active_history_{$controllerId}";
    }

    public static function activeHistoryId(TnController $controller): ?int
    {
        $cacheKey = self::cacheKey($controller->id);
        $cachedId = Cache::get($cacheKey);
        if ($cachedId) {
            return (int) $cachedId;
        }

        $open = TnProcessHistory::where('tn_controller_id', $controller->id)
            ->whereNull('end_time')
            ->latest('id')
            ->first();

        if ($open) {
            Cache::forever($cacheKey, $open->id);
            return (int) $open->id;
        }

        return null;
    }

    public static function hasActiveHistory(TnController $controller): bool
    {
        return self::activeHistoryId($controller) !== null;
    }

    /** True jika data termasuk proses yang sedang direkam (atau tick penutup history aktif). */
    public static function shouldRecord(TnController $controller, int|float $heatingMv): bool
    {
        return ((float) $heatingMv) > 0 || self::hasActiveHistory($controller);
    }

    public static function track(TnController $controller, int|float $heatingMv): void
    {
        $cacheKey = self::cacheKey($controller->id);
        $activeHistoryId = self::activeHistoryId($controller);

        if ($heatingMv > 0 && !$activeHistoryId) {
            $history = TnProcessHistory::create([
                'source_type' => 'tn',
                'tn_controller_id' => $controller->id,
                'start_time' => Carbon::now(),
            ]);
            Cache::forever($cacheKey, $history->id);
        } elseif ($heatingMv == 0 && $activeHistoryId) {
            $history = TnProcessHistory::find($activeHistoryId);
            // Guard: jangan tutup 2x (balapan poller server + logging browser)
            if ($history && $history->end_time === null) {
                $endTime = Carbon::now();
                $readings = TnReading::where('tn_controller_id', $controller->id)
                    ->where('created_at', '>=', $history->start_time)
                    ->where('created_at', '<=', $endTime)
                    ->orderBy('created_at')
                    ->get()
                    ->toArray();
                $readings = TnGapInterpolator::deduplicateLogsBySecond($readings);
                $history->update([
                    'end_time' => $endTime,
                    'log_data' => $readings,
                ]);
            }
            Cache::forget($cacheKey);
        }
    }
}
