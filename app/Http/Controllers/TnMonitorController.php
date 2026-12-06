<?php

namespace App\Http\Controllers;

use App\Models\TnController;
use App\Models\TnReading;
use App\Services\TnGapInterpolator;
use App\Services\TnHistoryTracker;
use App\Services\TnModbusService;
use Illuminate\Http\Request;
use Inertia\Inertia;

class TnMonitorController extends Controller
{
    public function show(TnController $tn)
    {
        request()->session()->put([
            'active_mode' => 'tn',
            'active_tn_id' => $tn->id,
            'active_tn_model' => $tn->model_type,
        ]);

        $latestReading = $tn->readings()->latest()->first();

        $tn->load(['machine', 'scadaCanvas', 'scadaMappings' => fn ($q) => $q->orderBy('z_index')->orderBy('id')]);

        return Inertia::render('Tn/Monitor', [
            'controller' => $tn,
            'latestReading' => $latestReading,
        ]);
    }

    public function toggleRunStop(TnController $tn, TnModbusService $modbus)
    {
        $validated = request()->validate(['run' => 'required|boolean']);

        // TN coil 000001 uses 0 for RUN and 1 for STOP.
        $result = $modbus->writeSingleCoil($tn, 0, ! $validated['run']);
        
        if ($result['success']) {
            $msg = $validated['run'] ? 'START (RUN) berhasil dikirim via Modbus (Tanpa Jumper 18-21).' : 'STOP berhasil dikirim.';
            if (request()->wantsJson() || request()->header('Accept') === 'application/json') {
                return response()->json(['success' => true, 'message' => $msg]);
            }
            return back()->with('success', $msg);
        }

        if (request()->wantsJson() || request()->header('Accept') === 'application/json') {
            return response()->json(['success' => false, 'message' => 'Gagal mengirim perintah: ' . ($result['error'] ?? 'Unknown error')], 422);
        }
        return back()->with('error', 'Command failed: ' . $result['error']);
    }

    public function setSv(TnController $tn, TnModbusService $modbus)
    {
        $validated = request()->validate(['sv' => 'required|numeric|min:-1999|max:9999']);
        // Skala SV sesuai decimal_point aktif controller (301002 / 05_Operation_Parameter.md)
        $latestDp = (int) ($tn->readings()->latest('id')->value('decimal_point') ?? 0);
        $scale = 10 ** max(0, min(3, $latestDp));
        $rawSv = (int) round(((float) $validated['sv']) * $scale);
        // SV is Holding Register 400006 -> offset 5
        $result = $modbus->writeSingleRegister($tn, 5, $rawSv);

        if ($result['success']) {
            return back()->with('success', 'SV updated successfully.');
        }
        return back()->with('error', 'Command failed: ' . $result['error']);
    }

    public function startAutoTune(TnController $tn, TnModbusService $modbus)
    {
        // AT is Coil 000002 -> offset 1
        $result = $modbus->writeSingleCoil($tn, 1, true); // true sets AT

        if ($result['success']) {
            return back()->with('success', 'Auto-Tune started.');
        }
        return back()->with('error', 'Command failed: ' . $result['error']);
    }

    public function resetAlarm(TnController $tn, TnModbusService $modbus)
    {
        // Alarm reset is Coil 000003 -> offset 2 (02_Coil_Map.md: set 1 lalu kembalikan ke 0)
        $result = $modbus->writeSingleCoil($tn, 2, true);

        if ($result['success']) {
            usleep(100000);
            $modbus->writeSingleCoil($tn, 2, false);
            return back()->with('success', 'Alarms reset.');
        }
        return back()->with('error', 'Command failed: ' . $result['error']);
    }

    public function setMode(TnController $tn, TnModbusService $modbus)
    {
        // Auto/Manual is Holding Register 400003 -> offset 2
        $result = $modbus->writeSingleRegister($tn, 2, request('manual') ? 1 : 0);

        if ($result['success']) {
            return back()->with('success', 'Mode updated.');
        }
        return back()->with('error', 'Command failed: ' . $result['error']);
    }

    public function readings(TnController $tn)
    {
        $limit = request('limit', 1800); // 30 minutes of data at 1Hz
        $query = $tn->readings();
        if ($since = request('since')) {
            try {
                $query->where('created_at', '>=', \Carbon\Carbon::parse($since));
            } catch (\Throwable $e) {
                // abaikan filter invalid
            }
        }
        $readings = $query->latest()->limit($limit)->get()->reverse()->values()->toArray();
        return response()->json(TnGapInterpolator::deduplicateLogsBySecond($readings));
    }

    public function activeHistory(TnController $tn)
    {
        $active = \App\Models\TnProcessHistory::where('tn_controller_id', $tn->id)
            ->whereNull('end_time')
            ->latest('id')
            ->first();

        return response()->json([
            'active' => $active ? ['id' => $active->id, 'start_time' => $active->start_time] : null,
        ]);
    }

    public function saveHistory(TnController $tn, Request $request)
    {
        $request->validate([
            'log_data' => 'required|array',
        ]);

        $logs = TnGapInterpolator::deduplicateLogsBySecond($request->log_data);
        if (empty($logs)) {
            return response()->json(['success' => false, 'message' => 'No logs to save']);
        }

        $startTime = $logs[0]['created_at'] ?? $logs[0]['timestamp'];
        $endTime = $logs[count($logs) - 1]['created_at'] ?? $logs[count($logs) - 1]['timestamp'];

        \App\Models\TnProcessHistory::create([
            'source_type' => 'tn',
            'tn_controller_id' => $tn->id,
            'start_time' => \Carbon\Carbon::parse($startTime),
            'end_time' => \Carbon\Carbon::parse($endTime),
            'log_data' => $logs,
        ]);

        return response()->json(['success' => true]);
    }

    public function destroyHistory(\App\Models\TnProcessHistory $history)
    {
        $history->delete();
        return back()->with('success', 'Process history deleted.');
    }

    public function ingestReading(TnController $tn, Request $request)
    {
        $validated = $request->validate([
            'pv' => 'required|numeric',
            'decimal_point' => 'nullable|integer',
            'sv' => 'nullable|numeric',
            'heating_mv' => 'nullable|numeric',
            'cooling_mv' => 'nullable|numeric',
            'run_status' => 'nullable',
            'auto_manual' => 'nullable',
            'out1_active' => 'nullable|boolean',
            'out2_active' => 'nullable|boolean',
            'at_running' => 'nullable|boolean',
            'alarm_bits' => 'nullable|integer',
            'event_bits' => 'nullable|integer',
            'ct1_current' => 'nullable|numeric',
            'ct2_current' => 'nullable|numeric',
            'pattern_current' => 'nullable|integer',
            'step_current' => 'nullable|integer',
            'process_time' => 'nullable|integer',
            'rest_time' => 'nullable|integer',
            'raw_registers' => 'nullable|array',
        ]);

        // Normalisasi ke boolean dgn semantik yg sama seperti PollTnControllers:
        // run_status: true = STOP (bit 8 menyala), false = RUN.
        // auto_manual: true = MANUAL (bit 7 menyala), false = AUTO.
        $normRun = function ($v) {
            if (is_bool($v)) return $v;
            if ($v === null || $v === '') return true; // default STOP (aman)
            if (is_numeric($v)) return (bool) $v;
            $s = strtoupper(trim((string) $v));
            if ($s === 'RUN') return false;
            if ($s === 'STOP') return true;
            return (bool) $v;
        };
        $normMode = function ($v) {
            if (is_bool($v)) return $v;
            if ($v === null || $v === '') return false; // default AUTO
            if (is_numeric($v)) return (bool) $v;
            $s = strtoupper(trim((string) $v));
            if (in_array($s, ['MANUAL', 'MAN', 'MANU'], true)) return true;
            if ($s === 'AUTO') return false;
            return (bool) $v;
        };
        $runStatus = array_key_exists('run_status', $validated) ? $normRun($validated['run_status']) : true;
        $autoManual = array_key_exists('auto_manual', $validated) ? $normMode($validated['auto_manual']) : false;

        $now = now();
        $heatingMv = $validated['heating_mv'] ?? 0;

        $tn->update([
            'is_online' => true,
            'last_seen_at' => $now,
            'last_error' => null,
            'current_pv' => $validated['pv'],
            'current_sv' => $validated['sv'] ?? $tn->current_sv,
        ]);

        // Data standby / tidak sedang direkam proses (heating_mv == 0 dan tidak ada history aktif)
        // tidak disimpan ke tabel tn_readings di VPS.
        if (!TnHistoryTracker::shouldRecord($tn, $heatingMv)) {
            return response()->json(['success' => true, 'reading_id' => null]);
        }

        $prev = $tn->readings()->latest('id')->first();

        $nextAttributes = [
            'tn_controller_id' => $tn->id,
            'pv' => $validated['pv'],
            'decimal_point' => array_key_exists('decimal_point', $validated) && $validated['decimal_point'] !== null
                ? (int) $validated['decimal_point']
                : (int) ($prev->decimal_point ?? 0),
            'sv' => array_key_exists('sv', $validated) && $validated['sv'] !== null
                ? $validated['sv']
                : ($prev->sv ?? 0),
            'heating_mv' => $heatingMv,
            'cooling_mv' => $validated['cooling_mv'] ?? 0,
            'run_status' => $runStatus,
            'auto_manual' => $autoManual,
            'out1_active' => array_key_exists('out1_active', $validated) ? (bool) $validated['out1_active'] : (bool) ($prev->out1_active ?? false),
            'out2_active' => array_key_exists('out2_active', $validated) ? (bool) $validated['out2_active'] : (bool) ($prev->out2_active ?? false),
            'at_running' => array_key_exists('at_running', $validated) ? (bool) $validated['at_running'] : (bool) ($prev->at_running ?? false),
            'alarm_bits' => array_key_exists('alarm_bits', $validated) ? (int) $validated['alarm_bits'] : (int) ($prev->alarm_bits ?? 0),
            'event_bits' => array_key_exists('event_bits', $validated) ? (int) $validated['event_bits'] : (int) ($prev->event_bits ?? 0),
            'ct1_current' => array_key_exists('ct1_current', $validated) ? $validated['ct1_current'] : ($prev->ct1_current ?? 0),
            'ct2_current' => array_key_exists('ct2_current', $validated) ? $validated['ct2_current'] : ($prev->ct2_current ?? 0),
            'pattern_current' => array_key_exists('pattern_current', $validated) ? (int) $validated['pattern_current'] : (int) ($prev->pattern_current ?? 0),
            'step_current' => array_key_exists('step_current', $validated) ? (int) $validated['step_current'] : (int) ($prev->step_current ?? 0),
            'process_time' => array_key_exists('process_time', $validated) ? (int) $validated['process_time'] : (int) ($prev->process_time ?? 0),
            'rest_time' => array_key_exists('rest_time', $validated) ? (int) $validated['rest_time'] : (int) ($prev->rest_time ?? 0),
            'created_at' => $now,
        ];

        // Pastikan hanya ada 1 data per detik (timpa dengan data & timestamp terbaru jika detik sama);
        // bila ada celah 1–3 detik (tanpa alarm), isi celah diam-diam dengan interpolasi linear.
        $reading = TnGapInterpolator::upsertReadingForSecond($tn, $nextAttributes, $now);

        // Auto-history: proses dianggap selesai saat heating_mv kembali 0 —
        // history langsung ditutup + snapshot log tersimpan (sama spt poller).
        TnHistoryTracker::track($tn, $heatingMv);

        // Push real-time ke browser via Reverb (monitor update <300ms,
        // tanpa menunggu polling 1 detik). Kegagalan broadcast tidak
        // boleh menggagalkan penyimpanan data.
        try {
            event(new \App\Events\TnDataReceived($tn, $reading));
        } catch (\Throwable $e) {
            \Illuminate\Support\Facades\Log::debug('TnDataReceived broadcast skipped: ' . $e->getMessage());
        }

        return response()->json(['success' => true, 'reading_id' => $reading->id]);
    }
}
