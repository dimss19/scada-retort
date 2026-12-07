<?php

namespace Tests\Feature;

use App\Models\TnController;
use App\Models\TnReading;
use App\Models\TnRecipeTemplate;
use App\Models\User;
use App\Services\F0Calculator;
use App\Services\TnRegisterMap;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class DatasheetComplianceTest extends TestCase
{
    use RefreshDatabase;

    public function test_f0_calculator_uses_trapezoidal_rule_with_timestamp_delta_and_fault_guards(): void
    {
        // n < 2 -> 0.00
        $this->assertEquals(0.0, F0Calculator::fromLogs([
            ['pv' => 121.1, 'created_at' => '2026-10-08T10:00:00Z'],
        ]));

        // 2 titik tepat 60 detik di 121.1°C => L = 1.0 => F0 = 1.00 min
        $this->assertEquals(1.0, F0Calculator::fromLogs([
            ['pv' => 121.1, 'created_at' => '2026-10-08T10:00:00Z'],
            ['pv' => 121.1, 'created_at' => '2026-10-08T10:01:00Z'],
        ]));

        // Gap > 120 detik di-skip
        $this->assertEquals(0.0, F0Calculator::fromLogs([
            ['pv' => 121.1, 'created_at' => '2026-10-08T10:00:00Z'],
            ['pv' => 121.1, 'created_at' => '2026-10-08T10:05:00Z'],
        ]));

        // Sensor fault OPEN (31000), HHHH (30000), LLLL (-30000) TIDAK boleh menghasilkan INF
        $this->assertEquals(0.0, F0Calculator::fromLogs([
            ['pv' => 31000, 'decimal_point' => 0, 'created_at' => '2026-10-08T10:00:00Z'],
            ['pv' => 30000, 'decimal_point' => 0, 'created_at' => '2026-10-08T10:00:10Z'],
            ['pv' => -30000, 'decimal_point' => 0, 'created_at' => '2026-10-08T10:00:20Z'],
        ]));

        // Configurable Tref & z
        $this->assertEquals(1.0, F0Calculator::fromLogs([
            ['pv' => 115.0, 'created_at' => '2026-10-08T10:00:00Z'],
            ['pv' => 115.0, 'created_at' => '2026-10-08T10:01:00Z'],
        ], tRef: 115.0, z: 10.0));
    }

    public function test_register_map_matches_tn_datasheet(): void
    {
        $ops = collect(TnRegisterMap::$holdingGroups['operation'])->keyBy('address');
        $this->assertEquals('timer_pause', $ops[400002]['name']);
        $this->assertEquals(0, $ops[400004]['min']);
        $this->assertEquals(1000, $ops[400004]['max']);
        $this->assertEquals(1, $ops[400007]['default']);
        $this->assertEquals('pid_2dof_select', $ops[400008]['name']);
        $this->assertEquals(1, $ops[400008]['max']);
    }

    public function test_recipe_validation_enforces_20_step_limit_and_mmss_format(): void
    {
        $user = User::factory()->create();

        $basePayload = [
            'recipe_code' => 'P0-TEST',
            'name' => 'Pattern 0',
            'product_name' => 'Test Product',
            'revision' => 1,
            'version' => '1.0',
            'status' => 'Draft',
            'time_unit' => 'MM.SS',
            'start_condition' => 'SSV',
            'pattern_end_state' => 'STOP',
            'pattern_number' => 0,
            'repetitions' => 0,
            'pid_group' => 0,
            'wait_width' => 20,
            'wait_time' => 0,
            'steps' => [
                ['step_name' => 'Step 1', 'target_sv' => 121.1, 'duration' => 160], // 60 > 59 invalid!
            ],
        ];

        $this->actingAs($user)
            ->post(route('tn.recipes.store'), $basePayload)
            ->assertSessionHasErrors(['steps.0.duration']);

        // 21 steps invalid (max 20)
        $tooManySteps = $basePayload;
        $tooManySteps['steps'] = array_fill(0, 21, ['step_name' => 'Step', 'target_sv' => 121.0, 'duration' => 100]);
        $this->actingAs($user)
            ->post(route('tn.recipes.store'), $tooManySteps)
            ->assertSessionHasErrors(['steps']);

        // Valid decimal SV 121.1 & valid MM.SS 1530
        $valid = $basePayload;
        $valid['steps'] = [
            ['step_name' => 'Cooling', 'target_sv' => 25.0, 'duration' => 500],
            ['step_name' => 'Steril', 'target_sv' => 121.1, 'duration' => 1530],
        ];
        $this->actingAs($user)
            ->postJson(route('tn.recipes.store'), $valid)
            ->assertOk();

        $recipe = TnRecipeTemplate::where('recipe_code', 'P0-TEST')->firstOrFail();
        $tnDp0 = TnController::create([
            'name' => 'TN DP0',
            'slave_id' => 5,
            'model_type' => 'TN',
            'control_model' => 'program',
            'is_online' => true,
        ]);
        TnReading::create([
            'tn_controller_id' => $tnDp0->id,
            'pv' => 120,
            'decimal_point' => 0,
            'sv' => 121,
            'heating_mv' => 0,
            'cooling_mv' => 0,
            'run_status' => true,
            'auto_manual' => false,
            'created_at' => now(),
        ]);

        // dp = 0 => 25.0 -> 25, 121.1 -> 121 (NOT 1211!)
        $pay = $this->actingAs($user)
            ->getJson(route('tn.recipes.device-payload', $recipe->id) . '?tn_id=' . $tnDp0->id)
            ->assertOk()
            ->json();

        $this->assertEquals(0, $pay['decimal_point']);
        $this->assertEquals(25, $pay['steps'][0]);
        $this->assertEquals(121, $pay['steps'][2]);
    }

    public function test_partial_fast_poll_preserves_previous_alarms_and_pattern_fields(): void
    {
        $user = User::factory()->create();
        $tn = TnController::create([
            'name' => 'TN Fast',
            'slave_id' => 6,
            'model_type' => 'TN',
            'control_model' => 'program',
            'is_online' => true,
        ]);

        // Full reading first
        $this->actingAs($user)->postJson(route('tn.ingest-reading', $tn->id), [
            'pv' => 1210,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 500,
            'run_status' => false,
            'auto_manual' => false,
            'out1_active' => true,
            'alarm_bits' => 1,
            'pattern_current' => 2,
            'step_current' => 3,
            'process_time' => 1205,
            'rest_time' => 255,
        ])->assertOk();

        // Fast reading omitting alarm_bits/pattern/step/time
        $this->actingAs($user)->postJson(route('tn.ingest-reading', $tn->id), [
            'pv' => 1212,
            'decimal_point' => 1,
            'sv' => 1210,
            'heating_mv' => 480,
            'run_status' => false,
            'auto_manual' => false,
            'out1_active' => true,
        ])->assertOk();

        $latest = TnReading::where('tn_controller_id', $tn->id)->latest('id')->firstOrFail();
        $this->assertEquals(1, $latest->alarm_bits);
        $this->assertEquals(2, $latest->pattern_current);
        $this->assertEquals(3, $latest->step_current);
        $this->assertEquals(1205, $latest->process_time);
        $this->assertEquals(255, $latest->rest_time);
    }

    public function test_esp_status_and_system_mode_require_auth_and_test_lock_removed(): void
    {
        $this->get('/esp/status')->assertRedirect('/login');
        $this->post('/system-mode', ['mode' => 'tn'])->assertRedirect('/login');
        $this->get('/test-lock')->assertNotFound();
    }

    public function test_login_does_not_redirect_inertia_to_json_esp_status_endpoint(): void
    {
        $user = User::factory()->create();

        // Simulasikan background fetch /esp/status saat sesi habis -> mengisi url.intended = /esp/status
        $this->get('/esp/status')->assertRedirect('/login');

        // Login via Inertia harus mengarah ke /dashboard, bukan /esp/status
        $response = $this->post('/login', [
            'email' => $user->email,
            'password' => 'password',
        ]);

        $response->assertRedirect('/dashboard');

        // Jika request X-Inertia entah bagaimana menghantam /esp/status, redirect ke /dashboard (bukan plain JSON)
        $version = (string) app(\App\Http\Middleware\HandleInertiaRequests::class)->version(request());
        $this->actingAs($user)
            ->withHeaders([
                'X-Inertia' => 'true',
                'X-Inertia-Version' => $version,
            ])
            ->get('/esp/status')
            ->assertRedirect(route('dashboard'));
    }
}
