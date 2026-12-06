<?php

use App\Http\Controllers\ProfileController;
use Illuminate\Foundation\Application;
use Illuminate\Support\Facades\Route;
use Inertia\Inertia;

Route::get('/', function () {
    return Inertia::render('Welcome', [
        'canLogin' => Route::has('login'),
        'canRegister' => Route::has('register'),
        'laravelVersion' => Application::VERSION,
        'phpVersion' => PHP_VERSION,
    ]);
});

Route::get('/dashboard', function (\Illuminate\Http\Request $request) {
    $request->session()->forget('active_mode');
    $selectedCode = 'RT-001';
    $lastSeen = \Illuminate\Support\Facades\Cache::get("device.{$selectedCode}.last_seen");
    $isEspOnline = $lastSeen && (now()->timestamp - $lastSeen < 30);
    $espIp = \Illuminate\Support\Facades\Cache::get("device.{$selectedCode}.ip");

    return Inertia::render('Dashboard', [
        'tnCount' => \App\Models\TnController::count(),
        'tnOnline' => \App\Models\TnController::where('is_online', true)->count(),
        'recipeCount' => \App\Models\TnRecipeTemplate::count(),
        'controllers' => \App\Models\TnController::all(),
        'espOnline' => (bool)$isEspOnline,
        'espIp' => $espIp,
    ]);
})->middleware(['auth', 'verified'])->name('dashboard');

Route::get('/esp/status', function () {
    $selectedCode = 'RT-001';
    $lastSeen = \Illuminate\Support\Facades\Cache::get("device.{$selectedCode}.last_seen");
    $isOnline = $lastSeen && (now()->timestamp - $lastSeen < 30);
    $ip = \Illuminate\Support\Facades\Cache::get("device.{$selectedCode}.ip");
    return response()->json([
        'is_online' => (bool)$isOnline,
        'ip' => $ip,
    ]);
})->name('esp.status');

Route::get('/test-lock', function () {
    $lock = \Illuminate\Support\Facades\Cache::lock('modbus_port_' . md5('COM6'), 5);
    $acquired = $lock->block(3);
    if ($acquired) $lock->release();
    return response()->json(['acquired' => $acquired, 'driver' => config('cache.default')]);
});

Route::post('/system-mode', function (\Illuminate\Http\Request $request) {
    $mode = $request->input('mode');
    if (in_array($mode, ['esp', 'tn'])) {
        $request->session()->put('active_mode', $mode);
    }
    return response()->json(['success' => true, 'mode' => $mode]);
})->name('system.mode');

Route::middleware('auth')->group(function () {
    Route::get('/scada', fn () => redirect()->route('tn.index'))->name('scada.index');
    Route::get('/historian', function (\Illuminate\Http\Request $request) {
        $source = $request->query('source', 'all');
        $tab = $request->query('tab', 'history');
        if (! in_array($tab, ['history', 'verifikasi'], true)) {
            $tab = 'history';
        }

        $query = \App\Models\TnProcessHistory::with('controller.machine')
            ->whereNotNull('end_time')
            ->orderByDesc('start_time');

        if ($source === 'tn') {
            $query->tn();
        } elseif ($source === 'esp') {
            $query->esp();
        }

        $histories = $query->get();
        $groups = \App\Models\HistoryGroup::orderBy('id')->get();
        $tnCount = \App\Models\TnProcessHistory::whereNotNull('end_time')->tn()->count();
        $espCount = \App\Models\TnProcessHistory::whereNotNull('end_time')->esp()->count();

        return Inertia::render('Operations', [
            'module' => 'historian',
            'histories' => $histories,
            'groups' => $groups,
            'currentSource' => $source,
            'initialTab' => $tab,
            'tnCount' => $tnCount,
            'espCount' => $espCount,
        ]);
    })->name('historian.index');
    Route::get('/historian/{history}', [\App\Http\Controllers\HistoryController::class, 'show'])->name('historian.show');
    Route::post('/historian/{history}/export-pdf', [\App\Http\Controllers\HistoryController::class, 'exportPdf'])->name('historian.export-pdf');
    Route::post('/historian/{history}/print-native', [\App\Http\Controllers\HistoryController::class, 'printNative'])->name('historian.print-native');
    Route::post('/history/{history}/verify', [\App\Http\Controllers\HistoryController::class, 'verify'])->name('tn.history.verify');
    Route::post('/history-groups', [\App\Http\Controllers\HistoryController::class, 'storeGroup'])->name('tn.history-groups.store');
    Route::put('/history-groups/{group}', [\App\Http\Controllers\HistoryController::class, 'updateGroup'])->name('tn.history-groups.update');
    Route::delete('/history-groups/{group}', [\App\Http\Controllers\HistoryController::class, 'destroyGroup'])->name('tn.history-groups.destroy');
    Route::get('/database', fn () => Inertia::render('Operations', ['module' => 'database']))->name('database.index');
    Route::redirect('/trend', '/tn')->name('trend.index');
    Route::redirect('/communication', '/tn')->name('communication.index');

    Route::get('/profile', [ProfileController::class, 'edit'])->name('profile.edit');
    Route::patch('/profile', [ProfileController::class, 'update'])->name('profile.update');
    Route::delete('/profile', [ProfileController::class, 'destroy'])->name('profile.destroy');

    Route::resource('devices', \App\Http\Controllers\ControllerDeviceController::class)->except('show');

    // === Temperature Recipe CRUD ===
    Route::prefix('recipes')->name('tn.recipes.')->group(function () {
        Route::get('/', [\App\Http\Controllers\TnRecipeController::class, 'index'])->name('index');
        Route::get('/create', [\App\Http\Controllers\TnRecipeController::class, 'create'])->name('create');
        Route::post('/', [\App\Http\Controllers\TnRecipeController::class, 'store'])->name('store');
        Route::get('/{recipe}/edit', [\App\Http\Controllers\TnRecipeController::class, 'edit'])->name('edit');
        Route::put('/{recipe}', [\App\Http\Controllers\TnRecipeController::class, 'update'])->name('update');
        Route::post('/{recipe}/duplicate', [\App\Http\Controllers\TnRecipeController::class, 'duplicate'])->name('duplicate');
        Route::patch('/{recipe}/archive', [\App\Http\Controllers\TnRecipeController::class, 'archive'])->name('archive');
        Route::delete('/{recipe}', [\App\Http\Controllers\TnRecipeController::class, 'destroy'])->name('destroy');
        Route::post('/{recipe}/apply/{tn?}', [\App\Http\Controllers\TnRecipeController::class, 'apply'])->name('apply');
        Route::post('/scan-all', [\App\Http\Controllers\TnRecipeController::class, 'scanAllPatterns'])->name('scan-all');
        Route::post('/scan-save', [\App\Http\Controllers\TnRecipeController::class, 'scanSave'])->name('scan-save');
        Route::get('/{recipe}/device-payload', [\App\Http\Controllers\TnRecipeController::class, 'devicePayload'])->name('device-payload');
        Route::post('/scan/{tn}', [\App\Http\Controllers\TnRecipeController::class, 'scanFromDevice'])->name('scan');
    });

    // === TN Controllers ===
    Route::prefix('tn')->group(function () {
        // CRUD
        Route::get('/', [\App\Http\Controllers\TnControllerController::class, 'index'])->name('tn.index');
        Route::get('/{tn}', [\App\Http\Controllers\TnControllerController::class, 'show'])->name('tn.show');
        Route::delete('/{tn}', [\App\Http\Controllers\TnControllerController::class, 'destroy'])->name('tn.destroy');
        Route::post('/{tn}/test', [\App\Http\Controllers\TnControllerController::class, 'testConnection'])->name('tn.test');

        // Monitor & Control
        Route::get('/{tn}/monitor', [\App\Http\Controllers\TnMonitorController::class, 'show'])->name('tn.monitor');
        Route::post('/{tn}/cmd/run-stop', [\App\Http\Controllers\TnMonitorController::class, 'toggleRunStop'])->name('tn.cmd.runstop');
        Route::post('/{tn}/cmd/set-sv', [\App\Http\Controllers\TnMonitorController::class, 'setSv'])->name('tn.cmd.setsv');
        Route::post('/{tn}/cmd/auto-tune', [\App\Http\Controllers\TnMonitorController::class, 'startAutoTune'])->name('tn.cmd.autotune');
        Route::post('/{tn}/cmd/alarm-reset', [\App\Http\Controllers\TnMonitorController::class, 'resetAlarm'])->name('tn.cmd.alarmreset');
        Route::post('/{tn}/cmd/set-mode', [\App\Http\Controllers\TnMonitorController::class, 'setMode'])->name('tn.cmd.setmode');
        Route::get('/{tn}/readings', [\App\Http\Controllers\TnMonitorController::class, 'readings'])->name('tn.readings');
        Route::get('/{tn}/active-history', [\App\Http\Controllers\TnMonitorController::class, 'activeHistory'])->name('tn.active-history');
        Route::post('/{tn}/history', [\App\Http\Controllers\TnMonitorController::class, 'saveHistory'])->name('tn.history.save');
        Route::delete('/history/{history}', [\App\Http\Controllers\TnMonitorController::class, 'destroyHistory'])->name('tn.history.destroy');
        Route::post('/{tn}/ingest-reading', [\App\Http\Controllers\TnMonitorController::class, 'ingestReading'])->name('tn.ingest-reading');
        // Port Management
        Route::get('/{tn}/port/list', [\App\Http\Controllers\TnPortController::class, 'list'])->name('tn.port.list');
        Route::post('/{tn}/port/scan', [\App\Http\Controllers\TnPortController::class, 'scan'])->name('tn.port.scan');
        Route::post('/{tn}/port/test', [\App\Http\Controllers\TnPortController::class, 'test'])->name('tn.port.test');
        Route::post('/{tn}/port/toggle-pin', [\App\Http\Controllers\TnPortController::class, 'togglePin'])->name('tn.port.toggle-pin');
        Route::post('/{tn}/port/select', [\App\Http\Controllers\TnPortController::class, 'select'])->name('tn.port.select');
        Route::get('/{tn}/port/status', [\App\Http\Controllers\TnPortController::class, 'status'])->name('tn.port.status');
    });

    // === ESP32 Monitoring Logger ===
    Route::prefix('esp')->group(function () {
        Route::get('/monitor', [\App\Http\Controllers\EspMonitorController::class, 'index'])->name('esp.monitor');
        Route::post('/history', [\App\Http\Controllers\EspMonitorController::class, 'saveHistory'])->name('esp.history.save');
        Route::post('/pattern', [\App\Http\Controllers\EspMonitorController::class, 'savePattern'])->name('esp.pattern.save');
        Route::get('/live', [\App\Http\Controllers\EspMonitorController::class, 'liveData'])->name('esp.live');
        Route::get('/stream', [\App\Http\Controllers\EspMonitorController::class, 'stream'])->name('esp.stream');
    });

    // SCADA POV
    Route::prefix('tn')->group(function () {
        Route::get('/{tn}/scada/edit', [\App\Http\Controllers\ScadaController::class, 'edit'])->name('tn.scada.edit');
        Route::post('/{tn}/scada/save', [\App\Http\Controllers\ScadaController::class, 'save'])->name('tn.scada.save');
        Route::post('/{tn}/scada/canvas', [\App\Http\Controllers\ScadaController::class, 'updateCanvas'])->name('tn.scada.canvas');
        Route::post('/{tn}/scada/mappings', [\App\Http\Controllers\ScadaController::class, 'saveMappings'])->name('tn.scada.mappings');
        Route::post('/{tn}/scada/upload-bg', [\App\Http\Controllers\ScadaController::class, 'uploadBackground'])->name('tn.scada.upload-bg');
    });

});

require __DIR__.'/auth.php';
require __DIR__.'/installer.php';


