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
 */
class TnHistoryTracker
{
    public static function track(TnController $controller, int|float $heatingMv): void
    {
        $cacheKey = "tn_active_history_{$controller->id}";
        $activeHistoryId = Cache::get($cacheKey);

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
                $history->update([
                    'end_time' => $endTime,
                    'log_data' => $readings,
                ]);
            }
            Cache::forget($cacheKey);
        }
    }
}
