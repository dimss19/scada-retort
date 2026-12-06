<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use App\Models\TnController;
use App\Models\TnReading;
use App\Services\TnModbusService;
use App\Services\TnGapInterpolator;
use App\Services\TnHistoryTracker;
use App\Services\TnRegisterMap;
use App\Events\TnDataReceived;
use Carbon\Carbon;

class PollTnControllers extends Command
{
    protected $signature = 'tn:poll {--interval=1 : Polling interval in seconds} {--once : Poll controllers once and exit} {--controller= : Poll one TN controller id only}';
    protected $description = 'Poll TN Controllers for monitoring data';

    public function handle(TnModbusService $modbus)
    {
        $interval = (int) $this->option('interval');
        $this->info("Starting TN Controller polling every {$interval} second(s)...");

        // DB-failure backoff: jangan exit(1) saat DB down, cukup tunggu & coba lagi.
        // Tanpa ini, systemd Restart=always akan restart tiap detik -> spam
        // storage/logs/laravel.log (full stacktrace per gagal) + journal -> disk penuh.
        $dbFailCount = 0;

        do {
            $start = microtime(true);
            $controllerOption = $this->option('controller');
            try {
                $controllers = TnController::query()
                    ->when($controllerOption, function ($query, $val) {
                        $query->where(function ($q) use ($val) {
                            $q->where('id', $val)
                              ->orWhere('slave_id', $val)
                              ->orWhere('model_type', strtoupper($val))
                              ->orWhere('name', 'like', "%{$val}%");
                        });
                    })
                    ->get();
            } catch (\Throwable $e) {
                $dbFailCount++;
                // Pesan singkat ke stderr/journal saja, JANGAN Log::error stacktrace tiap detik.
                $this->warn('DB unavailable, retrying in 5s (' . $dbFailCount . 'x): ' . substr($e->getMessage(), 0, 150));
                sleep(5);
                if ($this->option('once')) return self::FAILURE;
                continue;
            }
            $dbFailCount = 0;

            if ($controllers->isEmpty()) {
                $this->warn("No TN controllers found matching '{$controllerOption}'.");
                if ($this->option('once')) break;
                sleep($interval);
                continue;
            }

            try {
                $allResults = $modbus->readAllControllers($controllers);
                $seenSlaves = [];

            if (!empty($allResults)) {
                foreach ($allResults as $slaveId => $ctrlResult) {
                    $controller = $controllers->firstWhere('slave_id', $slaveId);
                    if (!$controller) continue;
                    $seenSlaves[] = $slaveId;

                    if ($ctrlResult['success']) {
                        $data = $ctrlResult['data'];
                        if (count($data) < 24) {
                            $this->error("{$controller->name}: Expected 27 registers, got " . count($data));
                            continue;
                        }

                        $statusFlags = TnRegisterMap::decodeStatusFlag($data[7]);
                        // INT16 signed decode (04_Input_Register.md): nilai negatif & LLLL (-30000)
                        $toInt16 = static fn (int $v): int => $v >= 32768 ? $v - 65536 : $v;

                        $now = Carbon::now();
                        $heatingMv = $data[4] ?? 0;

                        $controller->update([
                            'is_online' => true,
                            'last_seen_at' => $now,
                            'last_error' => null,
                            'current_pv' => $toInt16((int) $data[0]),
                            'current_sv' => $toInt16((int) $data[3]),
                        ]);

                        // Data standby / tidak terekam proses tidak disimpan ke tn_readings
                        if (!TnHistoryTracker::shouldRecord($controller, $heatingMv)) {
                            continue;
                        }

                        $prev = $controller->readings()->latest('id')->first();
                        $nextAttributes = [
                            'tn_controller_id' => $controller->id,
                            'pv' => $toInt16((int) $data[0]),
                            'decimal_point' => $data[1],
                            'sv' => $toInt16((int) $data[3]),
                            'heating_mv' => $heatingMv,
                            'cooling_mv' => $data[5],
                            'run_status' => $statusFlags['run_status'],
                            'auto_manual' => $statusFlags['auto_manual'],
                            'out1_active' => $statusFlags['out1_active'],
                            'out2_active' => $statusFlags['out2_active'],
                            'at_running' => $statusFlags['at_running'],
                            'alarm_bits' => ((int) ($data[11] ?? 0)) | ((((int) ($data[7] ?? 0)) >> 10) & 0x3f),
                            'event_bits' => $data[10],
                            'ct1_current' => $data[12],
                            'ct2_current' => $data[13],
                            'pattern_current' => $data[19],
                            'step_current' => $data[20],
                            'process_time' => $data[21],
                            'rest_time' => $data[23],
                            'created_at' => $now,
                        ];

                        $reading = TnGapInterpolator::upsertReadingForSecond($controller, $nextAttributes, $now);

                        // Backend History Tracking (dibagi dgn ingest browser)
                        TnHistoryTracker::track($controller, $heatingMv);

                        static $isReverbAlive = null;
                        static $lastReverbCheck = 0;

                        if (time() - $lastReverbCheck > 5) {
                            $lastReverbCheck = time();
                            $fp = @fsockopen('127.0.0.1', 8080, $errno, $errstr, 0.02);
                            if ($fp) {
                                $isReverbAlive = true;
                                fclose($fp);
                            } else {
                                $isReverbAlive = false;
                            }
                        }

                        if ($isReverbAlive) {
                            try {
                                event(new TnDataReceived($controller, $reading));
                            } catch (\Throwable $e) {
                                $isReverbAlive = false;
                            }
                        }

                        if (!$wasOnline) {
                            $this->info("Controller {$controller->name} (slave {$slaveId}) is now online.");
                        }
                    } else {
                        $wasOnline = $controller->is_online;
                        $controller->update([
                            'is_online' => false,
                            'last_error' => \Illuminate\Support\Str::limit($ctrlResult['error'] ?? 'Unknown error', 250),
                        ]);
                        if ($wasOnline) {
                            $this->error("Controller {$controller->name} (slave {$slaveId}) went offline: {$ctrlResult['error']}");
                        }
                    }
                }
            }

            // Mark controllers not in batch result as offline
            foreach ($controllers as $controller) {
                if (!in_array($controller->slave_id, $seenSlaves)) {
                    $wasOnline = $controller->is_online;
                    try {
                        $controller->update([
                            'is_online' => false,
                            'last_error' => 'No response from slave in batch poll.',
                        ]);
                    } catch (\Throwable $e) {
                        $this->warn('DB unavailable saat update offline, retry 5s.');
                        sleep(5);
                        if ($this->option('once')) return self::FAILURE;
                        continue 2;
                    }
                    if ($wasOnline) {
                        $this->warn("Controller {$controller->name} (slave {$controller->slave_id}) went offline: No data in batch response.");
                    }
                }
            }
            } catch (\Illuminate\Database\QueryException | \PDOException $e) {
                $this->warn('DB unavailable saat simpan reading, retry 5s: ' . substr($e->getMessage(), 0, 150));
                sleep(5);
                if ($this->option('once')) return self::FAILURE;
                continue;
            } catch (\Throwable $e) {
                // Error non-DB (modbus dsb): jangan crash-loop, catat singkat lalu lanjut.
                $this->warn('Poll error, lanjut: ' . substr($e->getMessage(), 0, 150));
                sleep(1);
            }

            $elapsed = microtime(true) - $start;
            $sleep = max(0, $interval - $elapsed);
            if (!$this->option('once') && $sleep > 0) {
                usleep((int)($sleep * 1000000));
            }
        } while (!$this->option('once'));
    }
}
