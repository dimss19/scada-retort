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
        $validated = $request->validate([
            'product' => ['required', 'string', 'max:100'],
            'batch_code' => ['nullable', 'string', 'max:50', Rule::unique('tn_process_histories')->ignore($history)],
            'scheduled_process' => ['nullable', 'string', 'max:100'],
            'min_f0_achieved' => ['nullable', 'numeric'],
            'target_f0' => ['nullable', 'numeric'],
            'process_deviation' => ['nullable', 'string', 'max:10'],
            'sterility_criterion' => ['nullable', 'string', 'max:10'],
            'thermal_record' => ['nullable', 'string', 'max:10'],
            'group_id' => ['nullable', 'exists:history_groups,id'],
        ]);

        $history->update(array_merge($validated, [
            'verification_status' => 'verified',
            'verified_by' => $request->user()->name,
            'verified_at' => now(),
        ]));

        return back()->with('success', "Batch #{$history->id} berhasil diverifikasi.");
    }

    public function storeGroup(Request $request)
    {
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
