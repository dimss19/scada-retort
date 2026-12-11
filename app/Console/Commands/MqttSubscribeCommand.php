<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use PhpMqtt\Client\Facades\MQTT;
use App\Events\SensorDataReceived;
use App\Events\OtaProgressUpdated;

class MqttSubscribeCommand extends Command
{
    /**
     * The name and signature of the console command.
     *
     * @var string
     */
    protected $signature = 'mqtt:subscribe';

    /**
     * The console command description.
     *
     * @var string
     */
    protected $description = 'Subscribe to MQTT topics and listen for messages';

    /**
     * Execute the console command.
     *
     * @return int
     */
    public function handle(): int
    {
        $this->info('Starting MQTT Listener...');
        $csvStorageDir = storage_path('app/mqtt-csv');
        if (!is_dir($csvStorageDir)) {
            mkdir($csvStorageDir, 0755, true);
        }

        // Active CSV upload tracking [key => ['file_path' => ..., 'size' => ..., 'sha256' => ...]]
        $activeUploads = [];
        $running = true;

        while ($running) {
            try {
                $this->info('Connecting to MQTT broker...');
                $mqtt = MQTT::connection();

                // Topic: retort/data (sensor data realtime)
                $mqtt->subscribe('retort/data', function (string $topic, string $message) {
                    $payload = json_decode($message, true);
                    if (!is_array($payload)) return;

                    $machineCode = $payload['machine_code'] ?? $payload['id'] ?? 'RT-001';

                    // Normalize payload fields for unified consumption
                    $normalized = [
                        'machine_code' => $machineCode,
                        'id' => $machineCode,
                        'pv' => isset($payload['actual']) ? (float)$payload['actual'] : (isset($payload['pv']) ? (float)$payload['pv'] : null),
                        'sv' => isset($payload['setting']) ? (float)$payload['setting'] : (isset($payload['sv']) ? (float)$payload['sv'] : null),
                        'actual' => isset($payload['actual']) ? (float)$payload['actual'] : (isset($payload['pv']) ? (float)$payload['pv'] : null),
                        'setting' => isset($payload['setting']) ? (float)$payload['setting'] : (isset($payload['sv']) ? (float)$payload['sv'] : null),
                        'mv' => isset($payload['mv']) ? (float)$payload['mv'] : 0.0,
                        'phase' => $payload['phase'] ?? 'IDLE',
                        'ps' => $payload['ps'] ?? '00.00',
                        'tot' => $payload['tot'] ?? '00:00',
                        'stp' => $payload['stp'] ?? '00:00',
                        'pattern' => $payload['pattern'] ?? 0,
                        'step' => $payload['step'] ?? 0,
                        'run' => filter_var($payload['run'] ?? false, FILTER_VALIDATE_BOOLEAN),
                        'logging' => filter_var($payload['logging'] ?? false, FILTER_VALIDATE_BOOLEAN),
                        'ts' => $payload['ts'] ?? now()->toDateTimeString(),
                        'iso' => $payload['iso'] ?? now()->toIso8601String(),
                        'recorded_at' => now()->toDateTimeString(),
                    ];

                    // Broadcast to private websocket channel
                    broadcast(new SensorDataReceived($machineCode, $normalized));

                    // Cache device state and recent ESP telemetry
                    \Illuminate\Support\Facades\Cache::put("device.{$machineCode}.run", $normalized['run'], now()->addMinutes(5));
                    \Illuminate\Support\Facades\Cache::put("device.{$machineCode}.last_seen", now()->timestamp, now()->addMinutes(5));
                    \Illuminate\Support\Facades\Cache::put("esp_latest_telemetry_{$machineCode}", $normalized, now()->addMinutes(15));
                    
                    // Increment SSE sequence for realtime stream push
                    // (get+put, bukan increment(): increment() database-cache
                    // gagal diam-diam saat key belum ada sehingga seq macet)
                    $seqKey = "esp_telemetry_seq_{$machineCode}";
                    $seq = (int) \Illuminate\Support\Facades\Cache::get($seqKey, 0) + 1;
                    \Illuminate\Support\Facades\Cache::put($seqKey, $seq, now()->addMinutes(15));

                    // Keep rolling buffer of last 120 telemetry points for live chart initialization
                    $historyKey = "esp_telemetry_history_{$machineCode}";
                    $history = \Illuminate\Support\Facades\Cache::get($historyKey, []);
                    if (!is_array($history)) $history = [];
                    $history[] = $normalized;
                    if (count($history) > 120) {
                        $history = array_slice($history, -120);
                    }
                    \Illuminate\Support\Facades\Cache::put($historyKey, $history, now()->addHours(2));
                });

                // Topic: retort/system (Watchdog / Boot / Pattern Events from ESP32)
                $mqtt->subscribe('retort/system', function (string $topic, string $message) {
                    $payload = json_decode($message, true);
                    if (!is_array($payload)) return;

                    $machineCode = $payload['id'] ?? $payload['machine_code'] ?? 'RT-001';
                    $this->info("Received system event for {$machineCode}: " . $message);
                    \Illuminate\Support\Facades\Cache::put("esp_latest_system_event_{$machineCode}", $payload, now()->addHours(6));
                });

                // Topic: retort/csv/meta (ESP32 completed process CSV/TXT metadata)
                $mqtt->subscribe('retort/csv/meta', function (string $topic, string $message) use (&$activeUploads, $csvStorageDir, $mqtt) {
                    $payload = json_decode($message, true);
                    if (!is_array($payload)) return;

                    $machineCode = trim((string)($payload['id'] ?? 'RT-001'));
                    $rawFile = (string)($payload['file'] ?? '');
                    $filename = $this->sanitizeCsvFilename($rawFile);
                    $transferId = trim((string)($payload['transfer_id'] ?? ''));
                    $size = (int)($payload['size'] ?? 0);
                    $sha256 = strtolower(trim((string)($payload['sha256'] ?? '')));

                    if (!$this->isValidMachineCode($machineCode)) {
                        $this->warn("[CSV META ERR] Invalid machine_id: {$machineCode}");
                        if ($transferId !== '') {
                            $this->sendCsvAck($mqtt, $machineCode, basename($rawFile), $transferId, 'error', 'id mesin tidak valid');
                        }
                        return;
                    }

                    if ($transferId === '' || !preg_match('/^[A-Za-z0-9_-]{1,64}$/', $transferId)) {
                        $this->warn("[CSV META ERR] Invalid transfer_id for {$machineCode}/{$rawFile}");
                        return;
                    }

                    if ($filename === null) {
                        $safeDisplay = basename($rawFile);
                        $this->warn("[CSV META ERR] nama file CSV tidak valid: {$machineCode}/{$safeDisplay} (transfer_id: {$transferId})");
                        $this->sendCsvAck($mqtt, $machineCode, $safeDisplay, $transferId, 'error', 'nama file CSV tidak valid');
                        return;
                    }

                    if ($size <= 0 || $size > 10 * 1024 * 1024) {
                        $this->warn("[CSV META ERR] Invalid size {$size} for {$machineCode}/{$filename} (transfer_id: {$transferId})");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'ukuran file tidak valid');
                        return;
                    }

                    if ($sha256 !== '' && !preg_match('/^[0-9a-f]{64}$/', $sha256)) {
                        $this->warn("[CSV META ERR] Invalid sha256 for {$machineCode}/{$filename} (transfer_id: {$transferId})");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'SHA-256 tidak valid');
                        return;
                    }

                    $this->cleanupStaleUploads($activeUploads);

                    $key = $this->makeUploadKey($machineCode, $transferId, $filename);

                    // Cegah sesi ganda bila file yang sama (sha256 sama) dikirim ulang
                    if ($sha256 !== '' && $this->isSha256AlreadyImported($machineCode, $sha256)) {
                        $activeUploads[$key] = [
                            'machine_code' => $machineCode,
                            'file' => $filename,
                            'transfer_id' => $transferId,
                            'size' => $size,
                            'sha256' => $sha256,
                            'path' => null,
                            'next_index' => 0,
                            'received' => 0,
                            'already_imported' => true,
                            'error' => null,
                            'updated_at' => time(),
                        ];
                        $this->info("[CSV OK] Duplicate SHA-256 already imported for {$machineCode}/{$filename} (transfer_id: {$transferId}) — imported");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'imported', 'Already imported');
                        return;
                    }

                    $partPath = "{$csvStorageDir}/{$key}.part";
                    if (file_put_contents($partPath, '') === false) {
                        $this->error("[CSV META ERR] Failed to create part file: {$partPath}");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'Gagal membuat file sementara');
                        return;
                    }

                    $activeUploads[$key] = [
                        'machine_code' => $machineCode,
                        'file' => $filename,
                        'transfer_id' => $transferId,
                        'size' => $size,
                        'sha256' => $sha256,
                        'path' => $partPath,
                        'next_index' => 0,
                        'received' => 0,
                        'already_imported' => false,
                        'error' => null,
                        'updated_at' => time(),
                    ];

                    $this->info("[DATA META] {$machineCode}/{$filename} ({$size} bytes, transfer_id: {$transferId})");
                });

                // Topic: retort/csv/chunk (ESP32 completed process data chunks)
                $mqtt->subscribe('retort/csv/chunk', function (string $topic, string $message) use (&$activeUploads) {
                    $payload = json_decode($message, true);
                    if (!is_array($payload)) return;

                    $machineCode = trim((string)($payload['id'] ?? 'RT-001'));
                    $filename = $this->sanitizeCsvFilename((string)($payload['file'] ?? ''));
                    $transferId = trim((string)($payload['transfer_id'] ?? ''));
                    if ($filename === null || $transferId === '') return;

                    $key = $this->makeUploadKey($machineCode, $transferId, $filename);
                    if (!isset($activeUploads[$key])) return;

                    $activeUploads[$key]['updated_at'] = time();

                    if (!empty($activeUploads[$key]['already_imported']) || !empty($activeUploads[$key]['error'])) {
                        return;
                    }

                    if (isset($payload['index'])) {
                        $index = (int)$payload['index'];
                        $expectedIndex = (int)$activeUploads[$key]['next_index'];
                        if ($index < $expectedIndex) {
                            // Duplikat chunk dari QoS 1 retransmit -> abaikan
                            return;
                        }
                        if ($index !== $expectedIndex) {
                            $activeUploads[$key]['error'] = "chunk tidak urut: {$index}, diharapkan {$expectedIndex}";
                            $this->warn("[CSV CHUNK ERR] {$machineCode}/{$filename} (transfer_id: {$transferId}): {$activeUploads[$key]['error']}");
                            return;
                        }
                    }

                    $chunkData = base64_decode((string)($payload['data'] ?? ''), true);
                    if ($chunkData === false || $chunkData === '') {
                        $activeUploads[$key]['error'] = 'chunk base64 tidak valid';
                        $this->warn("[CSV CHUNK ERR] {$machineCode}/{$filename} (transfer_id: {$transferId}): invalid base64");
                        return;
                    }

                    $written = file_put_contents($activeUploads[$key]['path'], $chunkData, FILE_APPEND);
                    if ($written === false) {
                        $activeUploads[$key]['error'] = 'gagal menulis chunk';
                        return;
                    }

                    $activeUploads[$key]['next_index']++;
                    $activeUploads[$key]['received'] += strlen($chunkData);
                });

                // Topic: retort/csv/end (ESP32 finished sending chunks -> verify & import)
                $mqtt->subscribe('retort/csv/end', function (string $topic, string $message) use (&$activeUploads, $mqtt) {
                    $payload = json_decode($message, true);
                    if (!is_array($payload)) return;

                    $machineCode = trim((string)($payload['id'] ?? 'RT-001'));
                    $rawFile = (string)($payload['file'] ?? '');
                    $filename = $this->sanitizeCsvFilename($rawFile);
                    $transferId = trim((string)($payload['transfer_id'] ?? ''));
                    $endSize = isset($payload['size']) ? (int)$payload['size'] : 0;
                    $endSha = strtolower(trim((string)($payload['sha256'] ?? '')));

                    if ($transferId === '') return;

                    if ($filename === null) {
                        $safeDisplay = basename($rawFile);
                        $this->warn("[CSV END ERR] nama file CSV tidak valid: {$machineCode}/{$safeDisplay} (transfer_id: {$transferId})");
                        $this->sendCsvAck($mqtt, $machineCode, $safeDisplay, $transferId, 'error', 'nama file CSV tidak valid');
                        return;
                    }

                    $key = $this->makeUploadKey($machineCode, $transferId, $filename);

                    if (!isset($activeUploads[$key])) {
                        // Jika file dengan sha256 yang sama sudah pernah diimpor, anggap sukses
                        if ($endSha !== '' && $this->isSha256AlreadyImported($machineCode, $endSha)) {
                            $this->info("[CSV OK] Duplicate SHA-256 already imported on END for {$machineCode}/{$filename} (transfer_id: {$transferId}) — imported");
                            $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'imported', 'Already imported');
                            return;
                        }
                        $this->warn("[CSV END] No active upload found for key {$key}");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'Metadata upload belum diterima');
                        return;
                    }

                    $upload = $activeUploads[$key];
                    unset($activeUploads[$key]);

                    if (!empty($upload['already_imported'])) {
                        $this->info("[CSV OK] Duplicate SHA-256 confirmed on END for {$machineCode}/{$filename} (transfer_id: {$transferId}) — imported");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'imported', 'Already imported');
                        return;
                    }

                    $partPath = $upload['path'];
                    $expectedSize = $endSize > 0 ? $endSize : (int)($upload['size'] ?? 0);
                    $expectedSha = $endSha !== '' ? $endSha : (string)($upload['sha256'] ?? '');

                    if (!empty($upload['error'])) {
                        $this->error("[CSV ERR] Upload error for {$machineCode}/{$filename} (transfer_id: {$transferId}): {$upload['error']}");
                        if ($partPath) @unlink($partPath);
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', $upload['error']);
                        return;
                    }

                    if (!$partPath || !file_exists($partPath)) {
                        $this->error("[CSV ERR] Part file not found: {$partPath}");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'File not found');
                        return;
                    }

                    $actualSize = (int)filesize($partPath);
                    if ($expectedSize > 0 && $actualSize !== $expectedSize) {
                        $this->error("[CSV ERR] Size mismatch for {$machineCode}/{$filename} (transfer_id: {$transferId}): actual {$actualSize} vs expected {$expectedSize}");
                        @unlink($partPath);
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', "Size mismatch ({$actualSize} != {$expectedSize})");
                        return;
                    }

                    $actualSha = strtolower((string)hash_file('sha256', $partPath));
                    if ($expectedSha !== '' && $actualSha !== $expectedSha) {
                        $this->error("[CSV ERR] SHA256 mismatch for {$machineCode}/{$filename} (transfer_id: {$transferId}): actual {$actualSha} vs expected {$expectedSha}");
                        @unlink($partPath);
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', 'Checksum mismatch');
                        return;
                    }

                    // Cek ulang deduplikasi SHA-256 sebelum impor
                    if ($this->isSha256AlreadyImported($machineCode, $actualSha)) {
                        @unlink($partPath);
                        $this->info("[CSV OK] Duplicate SHA-256 skipped for {$machineCode}/{$filename} (transfer_id: {$transferId}) — imported");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'imported', 'Already imported');
                        return;
                    }

                    // Kirim status processing (opsional) sebelum transaksi impor DB
                    $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'processing', 'Importing file');

                    // Parse dan impor dalam satu DB transaction; kirim "imported" hanya setelah commit
                    try {
                        $count = DB::transaction(function () use ($machineCode, $filename, $partPath) {
                            return $this->importCompletedCsv($machineCode, $filename, $partPath);
                        });
                        $this->markSha256Imported($machineCode, $actualSha, $filename);
                        $this->info("[CSV OK] {$machineCode}/{$filename} (transfer_id: {$transferId}): {$count} rows imported");
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'imported', "Imported {$count} readings");
                    } catch (\Throwable $e) {
                        $this->error("[CSV ERR] Failed to import {$machineCode}/{$filename} (transfer_id: {$transferId}): " . $e->getMessage());
                        $this->sendCsvAck($mqtt, $machineCode, $filename, $transferId, 'error', $e->getMessage());
                    } finally {
                        @unlink($partPath);
                    }
                });

                // Topic: retort/{machine_code}/ota/status
                $mqtt->subscribe('retort/+/ota/status', function (string $topic, string $message) {
                    $parts = explode('/', $topic);
                    if (count($parts) >= 4) {
                        $machineCode = $parts[1];
                        $payload = json_decode($message, true);
                        if ($payload) {
                            $status = $payload['status'] ?? 'unknown';
                            $progress = $payload['progress'] ?? 0;
                            $errorMsg = $payload['error_message'] ?? null;

                            broadcast(new OtaProgressUpdated(
                                $machineCode,
                                $status,
                                $progress,
                                $errorMsg
                            ));

                            // Update database for Rule 3
                            $device = \App\Models\Device::where('machine_code', $machineCode)->first();
                            if ($device) {
                                /** @var \App\Models\OtaDeployment|null $latestDeployment */
                                $latestDeployment = $device->otaDeployments()->latest()->first();
                                if ($latestDeployment) {
                                    $latestDeployment->update([
                                        'status' => $status,
                                        'progress' => $progress,
                                        'error_message' => $errorMsg,
                                        'completed_at' => in_array($status, ['success', 'failed', 'rollback']) ? now() : null,
                                    ]);
                                }
                            }
                        }
                    }
                });

                // Topic: retort/{machine_code}/config/ack
                $mqtt->subscribe('retort/+/config/ack', function (string $topic, string $message) {
                    $parts = explode('/', $topic);
                    if (count($parts) >= 4) {
                        $machineCode = $parts[1];
                        $this->info("Received config ACK for $machineCode: $message");
                    }
                });

                $this->info('MQTT Connected & Subscribed. Entering event loop...');
                $mqtt->loop(true);
            } catch (\Throwable $e) {
                $this->error('MQTT Exception: ' . $e->getMessage());
                $this->warn('Reconnecting in 5 seconds...');
                sleep(5);
            }
        }

        return self::SUCCESS;
    }

    /**
     * Validate and sanitize CSV/TXT filename from ESP32 (prevent path traversal)
     */
    protected function sanitizeCsvFilename(string $rawFilename): ?string
    {
        $name = basename(str_replace('\\', '/', trim($rawFilename)));
        if (!preg_match('/^\d{8}_\d{6}\.(txt|csv)$/i', $name)) {
            return null;
        }
        return $name;
    }

    /**
     * Validate machine_code format
     */
    protected function isValidMachineCode(string $machineCode): bool
    {
        return (bool) preg_match('/^[A-Za-z0-9_-]{1,32}$/', $machineCode);
    }

    /**
     * Build unique upload session key: machine_id + transfer_id + filename
     */
    protected function makeUploadKey(string $machineCode, string $transferId, string $filename): string
    {
        return "{$machineCode}_{$transferId}_{$filename}";
    }

    /**
     * Check if a file with the same SHA-256 was already imported for this machine
     */
    protected function isSha256AlreadyImported(string $machineCode, string $sha256): bool
    {
        if ($sha256 === '') {
            return false;
        }
        return Cache::has("esp_csv_imported_sha256_{$machineCode}_{$sha256}");
    }

    /**
     * Mark SHA-256 as imported (prevents duplicate sessions on resend)
     */
    protected function markSha256Imported(string $machineCode, string $sha256, string $filename): void
    {
        if ($sha256 === '') {
            return;
        }
        Cache::put("esp_csv_imported_sha256_{$machineCode}_{$sha256}", [
            'file' => $filename,
            'imported_at' => now()->toIso8601String(),
        ], now()->addDays(90));
    }

    /**
     * Remove abandoned upload sessions older than 10 minutes
     */
    protected function cleanupStaleUploads(array &$activeUploads): void
    {
        $cutoff = time() - 600;
        foreach ($activeUploads as $key => $upload) {
            if (($upload['updated_at'] ?? 0) < $cutoff) {
                if (!empty($upload['path']) && file_exists($upload['path'])) {
                    @unlink($upload['path']);
                }
                unset($activeUploads[$key]);
            }
        }
    }

    /**
     * Parse timestamp string from ESP TXT/CSV rows into WIB (Y-m-d H:i:s)
     */
    protected function parseRowTimestamp(?string $raw): string
    {
        $ts = trim((string) $raw);
        if ($ts !== '') {
            // Strip WIB/WITA/WIT timezone label that Carbon::parse may reject
            $cleaned = trim((string) preg_replace('/\s+(WIB|WITA|WIT)$/i', '', $ts));

            // DD-MM-YYYY HH:MM:SS
            if (preg_match('/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/', $cleaned, $m)) {
                return sprintf('%04d-%02d-%02d %02d:%02d:%02d', (int)$m[3], (int)$m[2], (int)$m[1], (int)$m[4], (int)$m[5], (int)$m[6]);
            }

            // YYYY-MM-DD HH:MM:SS
            if (preg_match('/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/', $cleaned)) {
                return $cleaned;
            }

            try {
                return \Carbon\Carbon::parse($cleaned, 'Asia/Jakarta')->timezone('Asia/Jakarta')->format('Y-m-d H:i:s');
            } catch (\Throwable) {
                // Fallback below
            }
        }

        return now()->timezone('Asia/Jakarta')->format('Y-m-d H:i:s');
    }

    /**
     * Send ACK back to ESP32 on retort/csv/ack (QoS 1)
     */
    protected function sendCsvAck($mqtt, string $machineCode, string $filename, string $transferId, string $status, string $message): void
    {
        $ack = [
            'id' => $machineCode,
            'file' => $filename,
            'transfer_id' => $transferId,
            'status' => $status,
            'message' => substr($message, 0, 120),
        ];
        try {
            $mqtt->publish('retort/csv/ack', json_encode($ack), 1);
            $this->info("[CSV ACK] Sent ACK {$status} to {$machineCode}/{$filename} (transfer_id: {$transferId})");
        } catch (\Throwable $e) {
            $this->error("[CSV ACK ERR] " . $e->getMessage());
        }
    }

    /**
     * Parse CSV or TXT file and store to TnProcessHistory
     */
    public function importCompletedFile(string $machineCode, string $filename, string $filePath): int
    {
        return $this->importCompletedCsv($machineCode, $filename, $filePath);
    }

    /**
     * Parse CSV or TXT file and store to TnProcessHistory (backward-compatible)
     */
    protected function importCompletedCsv(string $machineCode, string $filename, string $filePath): int
    {
        $handle = fopen($filePath, 'rb');
        if (!$handle) {
            throw new \RuntimeException("Cannot open file {$filePath}");
        }

        // Peek first non-empty line to detect delimiter (\t for TXT, ; or , for CSV)
        $firstLine = false;
        while (($candidate = fgets($handle)) !== false) {
            if (trim($candidate, " \t\r\n\xEF\xBB\xBF") !== '') {
                $firstLine = $candidate;
                break;
            }
        }
        if ($firstLine === false) {
            fclose($handle);
            throw new \RuntimeException("File is empty");
        }

        $firstLineTrimmed = trim($firstLine, "\r\n");
        if (str_contains($firstLineTrimmed, "\t")) {
            $delimiter = "\t";
        } elseif (str_contains($firstLineTrimmed, ";")) {
            $delimiter = ";";
        } else {
            $delimiter = ",";
        }

        // Parse header line
        $rawHeaders = str_getcsv($firstLineTrimmed, $delimiter);
        if (!is_array($rawHeaders) || empty($rawHeaders)) {
            fclose($handle);
            throw new \RuntimeException("File header not found");
        }

        // Normalize headers to lowercase for robust matching
        $lowerIndexes = [];
        foreach ($rawHeaders as $idx => $headerName) {
            $cleaned = strtolower(trim((string)$headerName, " \t\n\r\0\x0B\xEF\xBB\xBF"));
            if ($cleaned !== '') {
                $lowerIndexes[$cleaned] = $idx;
            }
        }

        $rows = [];
        while (($line = fgets($handle)) !== false) {
            $line = trim($line, "\r\n");
            if ($line === '') continue;

            $values = str_getcsv($line, $delimiter);
            if ($values === [null] || $values === [] || !is_array($values)) continue;

            $getVal = function(string ...$keys) use ($values, $lowerIndexes) {
                foreach ($keys as $key) {
                    $k = strtolower($key);
                    if (isset($lowerIndexes[$k]) && isset($values[$lowerIndexes[$k]])) {
                        $val = trim((string)$values[$lowerIndexes[$k]]);
                        if ($val !== '') {
                            return $val;
                        }
                    }
                }
                return null;
            };

            $actualVal = $getVal('actual', 'pv', 'temperature', 'temp');
            $actual = ($actualVal !== null && is_numeric($actualVal)) ? (float)$actualVal : 0.0;

            $settingVal = $getVal('setting', 'sv', 'target');
            $setting = ($settingVal !== null && is_numeric($settingVal)) ? (float)$settingVal : null;

            $mvVal = $getVal('mv', 'heating_mv', 'output');
            $mv = ($mvVal !== null && is_numeric($mvVal)) ? (float)$mvVal : 0.0;

            $phaseVal = $getVal('phase', 'process_status', 'status');
            $phase = ($phaseVal !== null) ? trim((string)$phaseVal) : 'IDLE';

            $iso = $getVal('iso');
            $tj = $getVal('tanggal jam', 'ts', 'timestamp', 'recorded_at', 'waktu');
            $ts = $iso ?? $tj;

            $recordedAt = $this->parseRowTimestamp($ts);

            $rows[] = [
                'pv' => $actual,
                'sv' => $setting,
                'actual' => $actual,
                'setting' => $setting,
                'mv' => $mv,
                'heating_mv' => $mv,
                'phase' => $phase,
                'process_status' => $phase,
                'created_at' => $recordedAt,
                'recorded_at' => $recordedAt,
            ];
        }
        fclose($handle);

        if (empty($rows)) {
            throw new \RuntimeException("CSV does not contain valid sensor data");
        }

        usort($rows, fn($a, $b) => strcmp($a['recorded_at'], $b['recorded_at']));

        $startTime = $rows[0]['recorded_at'];
        $endTime = $rows[count($rows) - 1]['recorded_at'];

        // Resolve or create TnController
        $machine = \App\Models\Machine::where('machine_code', $machineCode)->first();
        $controller = null;
        if ($machine) {
            $controller = \App\Models\TnController::where('machine_id', $machine->id)->first();
        }
        if (!$controller) {
            $controller = \App\Models\TnController::first();
        }
        if (!$controller) {
            $controller = \App\Models\TnController::create([
                'name' => "Autonics TN ({$machineCode})",
                'slave_id' => 1,
                'model_type' => 'TN',
                'control_model' => 'program',
                'is_online' => true,
            ]);
        }

        // Avoid duplicate insertion if exact same process timestamps exist
        $existing = \App\Models\TnProcessHistory::where('source_type', 'esp')
            ->where('device_code', $machineCode)
            ->where('start_time', $startTime)
            ->where('end_time', $endTime)
            ->first();

        if (!$existing) {
            \App\Models\TnProcessHistory::create([
                'source_type' => 'esp',
                'device_code' => $machineCode,
                'tn_controller_id' => $controller->id,
                'start_time' => $startTime,
                'end_time' => $endTime,
                'log_data' => $rows,
            ]);
        }

        return count($rows);
    }
}
