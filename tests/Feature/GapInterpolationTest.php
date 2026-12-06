<?php

namespace Tests\Feature;

use App\Models\TnController;
use App\Models\TnReading;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Carbon;
use Tests\TestCase;

class GapInterpolationTest extends TestCase
{
    use RefreshDatabase;

    private User $user;
    private TnController $controller;

    protected function setUp(): void
    {
        parent::setUp();
        $this->user = User::factory()->create();
        $this->controller = TnController::firstOrCreate(
            ['slave_id' => 3],
            [
                'name' => 'TN Autonics',
                'model_type' => 'TNL',
                'control_model' => 'program',
                'baudrate' => 9600,
                'parity' => 'N',
                'stopbits' => 2,
                'communication' => 'RS485',
            ],
        );
    }

    private function seedReading(Carbon $at, array $overrides = []): TnReading
    {
        return TnReading::create(array_merge([
            'tn_controller_id' => $this->controller->id,
            'pv' => 1000,
            'sv' => 1210,
            'heating_mv' => 800,
            'cooling_mv' => 0,
            'decimal_point' => 1,
            'run_status' => false,
            'auto_manual' => false,
            'out1_active' => true,
            'out2_active' => false,
            'at_running' => false,
            'alarm_bits' => 0,
            'event_bits' => 0,
            'ct1_current' => 100,
            'ct2_current' => 0,
            'pattern_current' => 1,
            'step_current' => 2,
            'process_time' => 100,
            'rest_time' => 200,
            'created_at' => $at,
        ], $overrides));
    }

    public function test_interpolates_1_missing_second_linearly(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1000, 'heating_mv' => 800]);

        Carbon::setTestNow($t0->copy()->addSeconds(2)); // 10:00:12 -> hilang 1 detik (:11)
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1020,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 840,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');

        $readings = TnReading::where('tn_controller_id', $this->controller->id)->orderBy('created_at')->get();
        $this->assertCount(3, $readings);
        $this->assertSame(1000, (int) $readings[0]->pv);
        $this->assertSame(1010, (int) $readings[1]->pv);
        $this->assertSame(820, (int) $readings[1]->heating_mv);
        $this->assertSame('2026-12-06 10:00:11', $readings[1]->created_at->format('Y-m-d H:i:s'));
        $this->assertSame(1020, (int) $readings[2]->pv);
    }

    public function test_interpolates_3_missing_seconds_linearly(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1000]);

        Carbon::setTestNow($t0->copy()->addSeconds(4)); // 10:00:14 -> hilang 3 detik (:11, :12, :13)
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1040,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 800,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');

        $pvs = TnReading::where('tn_controller_id', $this->controller->id)
            ->orderBy('created_at')
            ->pluck('pv')
            ->map(fn ($v) => (int) $v)
            ->all();

        $this->assertSame([1000, 1010, 1020, 1030, 1040], $pvs);
    }

    public function test_does_not_interpolate_when_gap_exceeds_3_missing_seconds(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1000]);

        Carbon::setTestNow($t0->copy()->addSeconds(5)); // 10:00:15 -> hilang 4 detik (> 3)
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1050,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 800,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');
        $this->assertSame(2, TnReading::where('tn_controller_id', $this->controller->id)->count());
    }

    public function test_does_not_interpolate_normal_1_second_interval_with_jitter(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10.000');
        $this->seedReading($t0, ['pv' => 1000]);

        Carbon::setTestNow($t0->copy()->addMilliseconds(1350)); // jitter normal 1.35s
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1005,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 800,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');
        $this->assertSame(2, TnReading::where('tn_controller_id', $this->controller->id)->count());
    }

    public function test_does_not_save_unrecorded_standby_data_to_vps(): void
    {
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 318,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 0,
            'run_status' => true,
            'alarm_bits' => 0,
        ]);

        $res->assertOk()
            ->assertExactJson(['success' => true, 'reading_id' => null]);

        $this->assertSame(0, TnReading::where('tn_controller_id', $this->controller->id)->count());
        $this->controller->refresh();
        $this->assertTrue((bool) $this->controller->is_online);
        $this->assertNotNull($this->controller->last_seen_at);
    }

    public function test_does_not_interpolate_when_previous_reading_had_active_alarm(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1300, 'heating_mv' => 500, 'alarm_bits' => 1]); // AL1 aktif sebelum putus

        Carbon::setTestNow($t0->copy()->addSeconds(3)); // hilang 2 detik
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1280,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 500,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');
        $this->assertSame(2, TnReading::where('tn_controller_id', $this->controller->id)->count());
    }

    public function test_does_not_interpolate_when_new_reading_has_active_alarm(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1210, 'heating_mv' => 500, 'alarm_bits' => 0]);

        Carbon::setTestNow($t0->copy()->addSeconds(3)); // hilang 2 detik, masuk lagi dengan AL2 menyala
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1350,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 500,
            'run_status' => false,
            'alarm_bits' => 2, // AL2 aktif
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');
        $this->assertSame(2, TnReading::where('tn_controller_id', $this->controller->id)->count());
    }

    public function test_does_not_interpolate_when_sensor_fault_occurs(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10');
        $this->seedReading($t0, ['pv' => 1000, 'heating_mv' => 500, 'alarm_bits' => 0]);

        Carbon::setTestNow($t0->copy()->addSeconds(2)); // hilang 1 detik, sensor OPEN (31000)
        $res = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 31000,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 500,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $res->assertOk()
            ->assertJson(['success' => true])
            ->assertJsonMissingPath('interpolated_count');
        $this->assertSame(2, TnReading::where('tn_controller_id', $this->controller->id)->count());
    }

    public function test_overwrites_same_second_duplicate_with_latest_value_and_timestamp(): void
    {
        $t0 = Carbon::parse('2026-12-06 10:00:10.150');
        Carbon::setTestNow($t0);
        $first = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1000,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 500,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        $first->assertOk();

        // Data kedua masuk di detik yang SAMA (10:00:10.850) -> harus menimpa, bukan duplikat
        $t0Later = Carbon::parse('2026-12-06 10:00:10.850');
        Carbon::setTestNow($t0Later);
        $second = $this->actingAs($this->user)->postJson(route('tn.ingest-reading', $this->controller), [
            'pv' => 1018,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 520,
            'run_status' => false,
            'alarm_bits' => 0,
        ]);
        Carbon::setTestNow();

        $second->assertOk();

        $readings = TnReading::where('tn_controller_id', $this->controller->id)->get();
        $this->assertCount(1, $readings);
        $this->assertSame(1018, (int) $readings[0]->pv);
        $this->assertSame(520, (int) $readings[0]->heating_mv);
        $this->assertSame($first->json('reading_id'), $second->json('reading_id'));
    }

    public function test_readings_endpoint_deduplicates_legacy_same_second_rows_keeping_latest(): void
    {
        $this->seedReading(Carbon::parse('2026-12-06 10:00:10'), ['pv' => 1000]);
        $this->seedReading(Carbon::parse('2026-12-06 10:00:10'), ['pv' => 1009]);
        $this->seedReading(Carbon::parse('2026-12-06 10:00:11'), ['pv' => 1020]);

        $res = $this->actingAs($this->user)->getJson(route('tn.readings', $this->controller));
        $res->assertOk();

        $rows = $res->json();
        $this->assertCount(2, $rows);
        $this->assertSame(1009, (int) $rows[0]['pv']);
        $this->assertSame(1020, (int) $rows[1]['pv']);
    }
}
