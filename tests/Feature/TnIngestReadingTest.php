<?php

namespace Tests\Feature;

use App\Models\Machine;
use App\Models\TnController;
use App\Models\TnReading;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class TnIngestReadingTest extends TestCase
{
    use RefreshDatabase;

    private function makeController(): TnController
    {
        $machine = Machine::create([
            'machine_code' => 'RT-T1',
            'machine_name' => 'Retort Test',
        ]);

        return TnController::create([
            'machine_id' => $machine->id,
            'name' => 'TNH Controller',
            'model_type' => 'TNH',
            'slave_id' => 2,
            'control_model' => 'program',
        ]);
    }

    private function payload(): array
    {
        // Payload persis seperti yg dikirim startBrowserLogging() (27 register @1000)
        return [
            'pv' => 1215,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 650,
            'cooling_mv' => 0,
            'run_status' => false, // RUN
            'auto_manual' => false, // AUTO
            'out1_active' => true,
            'out2_active' => false,
            'at_running' => false,
            'alarm_bits' => 0,
            'event_bits' => 0,
            'ct1_current' => 12,
            'ct2_current' => 0,
            'pattern_current' => 1,
            'step_current' => 2,
            'process_time' => 300,
            'rest_time' => 0,
        ];
    }

    public function test_browser_logging_payload_stored(): void
    {
        $user = User::factory()->create();
        $tn = $this->makeController();

        $res = $this->actingAs($user)->postJson(route('tn.ingest-reading', $tn->id), $this->payload());
        $res->assertOk()->assertJson(['success' => true]);

        $reading = TnReading::where('tn_controller_id', $tn->id)->latest('id')->first();
        $this->assertNotNull($reading);
        $this->assertEquals(1215, $reading->pv);
        $this->assertEquals(1210, $reading->sv);
        $this->assertFalse((bool) $reading->run_status); // RUN
        $this->assertFalse((bool) $reading->auto_manual); // AUTO
        $this->assertTrue((bool) $reading->out1_active);

        $tn->refresh();
        $this->assertTrue((bool) $tn->is_online);
        $this->assertNotNull($tn->last_seen_at);
    }

    public function test_string_status_values_normalized(): void
    {
        $user = User::factory()->create();
        $tn = $this->makeController();

        $payload = $this->payload();
        $payload['run_status'] = 'STOP';
        $payload['auto_manual'] = 'MANUAL';

        $res = $this->actingAs($user)->postJson(route('tn.ingest-reading', $tn->id), $payload);
        $res->assertOk();

        $reading = TnReading::where('tn_controller_id', $tn->id)->latest('id')->first();
        $this->assertTrue((bool) $reading->run_status);
        $this->assertTrue((bool) $reading->auto_manual);
    }

    public function test_guest_cannot_ingest(): void
    {
        $tn = $this->makeController();
        $this->postJson(route('tn.ingest-reading', $tn->id), $this->payload())->assertUnauthorized();
    }

    public function test_history_auto_closed_when_process_finished(): void
    {
        $user = User::factory()->create();
        $tn = $this->makeController();

        $baseTime = \Illuminate\Support\Carbon::parse('2026-12-06 10:00:00');
        $step = 0;
        $send = function (int $mv) use ($user, $tn, $baseTime, &$step) {
            \Illuminate\Support\Carbon::setTestNow($baseTime->copy()->addSeconds($step++));
            $payload = $this->payload();
            $payload['heating_mv'] = $mv;
            $payload['run_status'] = $mv > 0 ? false : true;
            return $this->actingAs($user)->postJson(route('tn.ingest-reading', $tn->id), $payload);
        };

        $send(0)->assertOk();   // idle: belum ada history
        $this->assertEquals(0, \App\Models\TnProcessHistory::where('tn_controller_id', $tn->id)->count());

        $send(650)->assertOk(); // heating mulai: history dibuka
        $send(640)->assertOk(); // masih heating: tetap 1 history terbuka
        $open = \App\Models\TnProcessHistory::where('tn_controller_id', $tn->id)->first();
        $this->assertNotNull($open);
        $this->assertNull($open->end_time);

        $send(0)->assertOk();   // selesai: history langsung ditutup + snapshot
        $open->refresh();
        $this->assertNotNull($open->end_time);
        $this->assertGreaterThanOrEqual(3, count($open->log_data ?? []));

        $send(0)->assertOk();   // mv=0 lagi: tidak boleh dobel
        \Illuminate\Support\Carbon::setTestNow();
        $this->assertEquals(1, \App\Models\TnProcessHistory::where('tn_controller_id', $tn->id)->count());
    }
}
