<?php

namespace App\Http\Controllers;

use App\Models\TnController;
use App\Services\TnModbusService;
use Inertia\Inertia;
use Symfony\Component\Process\Process;

class TnControllerController extends Controller
{
    public function index()
    {
        request()->session()->put('active_mode', 'tn');
        return Inertia::render('Tn/Index', [
            'controllers' => TnController::orderBy('id')->get(['id', 'name', 'slave_id', 'serial_port', 'is_online']),
        ]);
    }

    public function show(TnController $tn)
    {
        return redirect()->route('tn.monitor', $tn->id);
    }

    public function destroy(TnController $tn)
    {
        $tn->delete();
        return redirect()->route('tn.index')->with('success', 'TN Controller deleted successfully.');
    }

    private function detectSerialPort(): string
    {
        $fallback = config('tn.serial_port', 'AUTO');
        $scriptPath = base_path('scripts/modbus_bridge.py');
        $env = $_SERVER;
        if (!isset($env['SystemRoot'])) $env['SystemRoot'] = getenv('SystemRoot') ?: 'C:\\Windows';

        try {
            $python = PHP_OS_FAMILY === 'Windows' ? 'python' : 'python3';
            $process = new Process([$python, $scriptPath, 'list_ports'], null, $env);
            $process->setTimeout(10);
            $process->run();

            if ($process->isSuccessful()) {
                $result = json_decode($process->getOutput(), true);
                if ($result && isset($result['success']) && $result['success'] && !empty($result['ports'])) {
                    return $result['ports'][0]['device'];
                }
            }
        } catch (\Throwable $e) {
            // Fall back
        }

        if (PHP_OS_FAMILY !== 'Windows') {
            foreach (['/dev/ttyUSB*', '/dev/ttyACM*', '/dev/ttyAMA*', '/dev/ttyS*'] as $pattern) {
                $ports = glob($pattern);
                if (!empty($ports)) return $ports[0];
            }
            foreach (glob('/dev/serial/by-id/*') ?: [] as $port) {
                if (is_link($port)) return readlink($port);
            }
        }

        return $fallback;
    }

    public function testConnection(TnController $tn, TnModbusService $modbus)
    {
        $result = $modbus->testConnection($tn);
        if ($result['success']) {
            return response()->json(['message' => 'Connection successful', 'data' => $result['data']]);
        }
        return response()->json(['message' => 'Connection failed', 'error' => $result['error']], 500);
    }
}
