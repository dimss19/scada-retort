<?php

namespace Tests\Feature;

use App\Models\HistoryGroup;
use App\Models\TnController;
use App\Models\TnProcessHistory;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class HistoryVerificationTest extends TestCase
{
    use RefreshDatabase;

    private function makeFinishedHistory(array $overrides = []): TnProcessHistory
    {
        $tn = TnController::firstOrCreate(
            ['slave_id' => 2],
            [
                'name' => 'Retort TN',
                'model_type' => 'TN',
                'control_model' => 'program',
                'is_online' => true,
            ]
        );

        // 120 detik pada suhu 121.1C => F0 sistem = 2.00 min
        $logs = [];
        for ($i = 0; $i < 120; $i++) {
            $logs[] = [
                'pv' => 121.1,
                'sv' => 121.1,
                'decimal_point' => 0,
                'heating_mv' => 50,
                'created_at' => now()->subSeconds(120 - $i)->toIso8601String(),
            ];
        }

        return TnProcessHistory::create(array_merge([
            'source_type' => 'tn',
            'tn_controller_id' => $tn->id,
            'start_time' => now()->subMinutes(5),
            'end_time' => now(),
            'log_data' => $logs,
            'verification_status' => 'unverified',
        ], $overrides));
    }

    public function test_historian_supports_history_and_verifikasi_tabs(): void
    {
        $user = User::factory()->create();

        $this->actingAs($user)
            ->get(route('historian.index'))
            ->assertOk()
            ->assertInertia(fn ($page) => $page
                ->component('Operations')
                ->where('module', 'historian')
                ->where('initialTab', 'history')
            );

        $this->actingAs($user)
            ->get(route('historian.index', ['tab' => 'verifikasi']))
            ->assertOk()
            ->assertInertia(fn ($page) => $page
                ->component('Operations')
                ->where('module', 'historian')
                ->where('initialTab', 'verifikasi')
            );
    }

    public function test_can_verify_selected_completed_batch_and_auto_fail_when_f0_below_target(): void
    {
        $user = User::factory()->create(['name' => 'QA Inspector']);
        $group = HistoryGroup::create(['name' => 'Shift Pagi', 'color' => '#2563eb']);
        $history = $this->makeFinishedHistory();

        $response = $this->actingAs($user)->postJson(route('tn.history.verify', $history->id), [
            'product' => 'Rendang Kaleng',
            'batch_code' => 'B-2026-001',
            'scheduled_process' => '121.1C / 15 min',
            'min_f0_achieved' => 3.0,
            'target_f0' => 5.0, // systemF0 = 2.00 < 5.0 => must force FAIL
            'process_deviation' => 'None',
            'sterility_criterion' => 'PASS',
            'group_id' => $group->id,
        ]);

        $response->assertOk()->assertJson([
            'success' => true,
            'sterility_criterion' => 'FAIL',
        ]);

        $history->refresh();
        $this->assertEquals('verified', $history->verification_status);
        $this->assertEquals('FAIL', $history->sterility_criterion);
        $this->assertEquals('QA Inspector', $history->verified_by);
        $this->assertNotNull($history->verified_at);
        $this->assertEquals($group->id, $history->group_id);
    }

    public function test_cannot_reverify_already_verified_or_running_batch(): void
    {
        $user = User::factory()->create();
        $verified = $this->makeFinishedHistory(['verification_status' => 'verified']);
        $running = $this->makeFinishedHistory(['end_time' => null]);

        $payload = [
            'product' => 'Sarden',
            'batch_code' => 'B-2026-002',
            'scheduled_process' => '121C / 20 min',
            'min_f0_achieved' => 1.0,
            'target_f0' => 1.0,
            'process_deviation' => 'None',
            'sterility_criterion' => 'PASS',
        ];

        $this->actingAs($user)->postJson(route('tn.history.verify', $verified->id), $payload)->assertStatus(422);
        $this->actingAs($user)->postJson(route('tn.history.verify', $running->id), $payload)->assertStatus(422);
    }

    public function test_history_group_enforces_max_two_groups(): void
    {
        $user = User::factory()->create();

        $this->actingAs($user)->postJson(route('tn.history-groups.store'), ['name' => 'Group A', 'color' => '#2563eb'])->assertOk();
        $this->actingAs($user)->postJson(route('tn.history-groups.store'), ['name' => 'Group B', 'color' => '#10b981'])->assertOk();
        $this->actingAs($user)->postJson(route('tn.history-groups.store'), ['name' => 'Group C', 'color' => '#f59e0b'])->assertStatus(422);
    }
}
