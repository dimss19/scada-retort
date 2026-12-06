<?php

namespace App\Services;

use App\Models\Device;
use PhpMqtt\Client\Facades\MQTT;

class MqttService
{
    /**
     * Publish configuration to a specific device.
     */
    public function publishConfig(Device $device, array $config)
    {
        try {
            $topic = "retort/{$device->machine_code}/config/push";
            MQTT::publish($topic, json_encode($config), 1, true); // QoS 1, Retained
            return true;
        } catch (\Exception $e) {
            \Illuminate\Support\Facades\Log::error("MQTT Publish Config failed for device {$device->machine_code}: " . $e->getMessage());
            return false;
        }
    }

    /**
     * Notify device about a new OTA firmware.
     */
    public function publishOtaNotify(Device $device, string $downloadUrl)
    {
        try {
            $topic = "retort/{$device->machine_code}/ota/notify";
            $payload = ['download_url' => $downloadUrl];
            MQTT::publish($topic, json_encode($payload), 1);
            return true;
        } catch (\Exception $e) {
            \Illuminate\Support\Facades\Log::error("MQTT Publish OTA Notify failed for device {$device->machine_code}: " . $e->getMessage());
            return false;
        }
    }

    /**
     * Publish Pattern steps configuration to ESP32 device.
     */
    public function publishPattern($device, array $patternData)
    {
        if (app()->environment('testing')) {
            return true;
        }

        try {
            $machineCode = is_object($device) ? $device->machine_code : $device;
            $topic = "retort/{$machineCode}/pattern/push";

            $rawSteps = $patternData['steps'] ?? [];
            $steps = array_slice($rawSteps, 0, 20);
            foreach ($steps as &$s) {
                if (isset($s['step_name']) && strlen($s['step_name']) > 24) {
                    $s['step_name'] = substr($s['step_name'], 0, 24);
                }
            }
            unset($s);

            $payload = [
                'cmd' => 'SET_PATTERN',
                'machine_id' => $machineCode,
                'steps' => $steps,
                'time_unit' => $patternData['time_unit'] ?? 'MM.SS',
                'start_condition' => $patternData['start_condition'] ?? 'SSV',
                'wait_width' => (int) ($patternData['wait_width'] ?? 20),
                'wait_time' => (int) ($patternData['wait_time'] ?? 0),
                'pattern_number' => (int) ($patternData['pattern_number'] ?? 0),
                'repetitions' => (int) ($patternData['repetitions'] ?? 0),
                'pattern_end_state' => $patternData['pattern_end_state'] ?? 'STOP',
                'pid_group' => (int) ($patternData['pid_group'] ?? 0),
                'timestamp' => now()->toIso8601String(),
            ];

            $json = json_encode($payload);
            if (strlen($json) > 1800) {
                \Illuminate\Support\Facades\Log::warning("MQTT Pattern payload large (" . strlen($json) . " bytes) for machine {$machineCode}");
            }

            MQTT::publish($topic, $json, 1, true);

            // Also publish to general cmd topic for legacy/direct command listeners
            MQTT::publish("retort/cmd", "SET_PATTERN:{$machineCode}", 0);
            return true;
        } catch (\Exception $e) {
            \Illuminate\Support\Facades\Log::error("MQTT Publish Pattern failed for device: " . $e->getMessage());
            return false;
        }
    }
}
