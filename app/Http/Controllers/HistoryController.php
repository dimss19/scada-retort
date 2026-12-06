<?php

namespace App\Http\Controllers;

use App\Models\HistoryGroup;
use App\Models\TnProcessHistory;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Inertia\Inertia;

class HistoryController extends Controller
{
    public function show(TnProcessHistory $history)
    {
        $history->load('controller.machine');

        return Inertia::render('History/Show', [
            'batch' => $history,
            'groups' => HistoryGroup::orderBy('name')->get(['id', 'name', 'color']),
        ]);
    }

    public function verify(TnProcessHistory $history, Request $request)
    {
        if (! $history->end_time || $history->verification_status === 'verified') {
            $msg = 'Hanya batch proses selesai yang belum diverifikasi yang dapat diverifikasi.';
            if ($request->wantsJson()) {
                return response()->json(['success' => false, 'message' => $msg], 422);
            }
            return back()->withErrors(['batch' => $msg]);
        }

        $validated = $request->validate([
            'product' => ['required', 'string', 'max:100'],
            'batch_code' => ['required', 'string', 'max:50', Rule::unique('tn_process_histories', 'batch_code')->ignore($history->id)],
            'scheduled_process' => ['required', 'string', 'max:100'],
            'min_f0_achieved' => ['required', 'numeric', 'min:0'],
            'target_f0' => ['required', 'numeric', 'min:0'],
            'process_deviation' => ['required', Rule::in(['None', 'Minor', 'Major'])],
            'sterility_criterion' => ['required', Rule::in(['PASS', 'FAIL'])],
            'thermal_record' => ['nullable', Rule::in(['VERIFIED', 'REJECTED'])],
            'group_id' => ['nullable', 'exists:history_groups,id'],
        ]);

        $systemF0 = \App\Services\F0Calculator::fromLogs($history->log_data ?? []);
        $criterion = $validated['sterility_criterion'];
        if ($validated['target_f0'] !== null && $systemF0 < (float) $validated['target_f0']) {
            $criterion = 'FAIL';
        }

        $history->update([
            'product' => $validated['product'],
            'batch_code' => $validated['batch_code'],
            'scheduled_process' => $validated['scheduled_process'],
            'min_f0_achieved' => $validated['min_f0_achieved'],
            'target_f0' => $validated['target_f0'],
            'process_deviation' => $validated['process_deviation'],
            'sterility_criterion' => $criterion,
            'thermal_record' => $validated['thermal_record'] ?? 'VERIFIED',
            'group_id' => ! empty($validated['group_id']) ? $validated['group_id'] : null,
            'verification_status' => 'verified',
            'verified_by' => $request->user()?->name ?? 'Operator',
            'verified_at' => now(),
        ]);

        if ($request->wantsJson()) {
            return response()->json([
                'success' => true,
                'system_f0' => $systemF0,
                'sterility_criterion' => $criterion,
            ]);
        }

        return back()->with('success', "Batch #{$history->id} berhasil diverifikasi.");
    }

    public function storeGroup(Request $request)
    {
        if (HistoryGroup::count() >= 2) {
            if ($request->wantsJson()) {
                return response()->json(['success' => false, 'message' => 'Batas maksimal adalah 2 group.'], 422);
            }
            return back()->withErrors(['group' => 'Batas maksimal adalah 2 group.']);
        }

        $validated = $request->validate([
            'name' => ['required', 'string', 'max:50'],
            'color' => ['nullable', 'regex:/^#[0-9a-fA-F]{6}$/'],
        ]);

        $group = HistoryGroup::create([
            'name' => $validated['name'],
            'color' => $validated['color'] ?? '#2563eb',
        ]);

        if ($request->wantsJson()) {
            return response()->json(['success' => true, 'group' => $group]);
        }
        return back()->with('success', "Group '{$group->name}' dibuat.");
    }

    public function updateGroup(HistoryGroup $group, Request $request)
    {
        $validated = $request->validate([
            'name' => ['required', 'string', 'max:50'],
            'color' => ['nullable', 'regex:/^#[0-9a-fA-F]{6}$/'],
        ]);

        $group->update($validated);

        if ($request->wantsJson()) {
            return response()->json(['success' => true, 'group' => $group->fresh()]);
        }
        return back()->with('success', "Group '{$group->name}' diperbarui.");
    }

    public function destroyGroup(HistoryGroup $group, Request $request)
    {
        $name = $group->name;
        $group->delete(); // histories ikut ter-null (nullOnDelete)

        if ($request->wantsJson()) {
            return response()->json(['success' => true]);
        }
        return back()->with('success', "Group '{$name}' dihapus.");
    }

    public function exportPdf(TnProcessHistory $history, Request $request)
    {
        $validated = $request->validate([
            'html' => ['required', 'string', 'max:2000000'],
        ]);

        $pdf = \Barryvdh\DomPDF\Facade\Pdf::loadHTML($validated['html'])
            ->setPaper('a4', 'portrait')
            ->setOption('isHtml5ParserEnabled', true);

        return $pdf->download("Laporan_Batch_{$history->id}.pdf");
    }

    public function printNative(TnProcessHistory $history, Request $request)
    {
        $request->validate([
            'html' => ['nullable', 'string', 'max:2000000'],
        ]);

        return response()->json(['success' => true]);
    }
}
