import React, { ReactNode, useMemo, useState } from 'react';
import { Link, router } from '@inertiajs/react';
import {
    AlertCircle,
    CheckCircle2,
    ClipboardCheck,
    Download,
    Eye,
    FileText,
    Pencil,
    Plus,
    Search,
    X,
} from 'lucide-react';
import { calculateF0FromLogs } from '@/Pages/Tn/retortTelemetry';
import { compareF0, getHistoryStatus } from './historyHelpers';

export interface VerificationGroup {
    id: number;
    name: string;
    color: string;
}

interface Props {
    histories: any[];
    groups: VerificationGroup[];
    onDownload: (batch: any, format: 'excel' | 'pdf') => void;
}

const Panel = ({ title, children, className = '' }: { title?: string; children: ReactNode; className?: string }) => (
    <section className={`rounded-3xl border border-slate-200/90 bg-white/95 p-6 sm:p-7 shadow-lg backdrop-blur-xl ${className}`}>
        {title && <h3 className="mb-4 text-xl font-extrabold text-slate-900">{title}</h3>}
        {children}
    </section>
);

const normalizePv = (l: any): number => {
    const raw = Number(l?.pv ?? l?.actual ?? 0);
    const dp = Number(l?.decimal_point ?? 0);
    let pv = dp > 0 ? raw / Math.pow(10, dp) : raw;
    if (pv > 300) pv = pv / 10;
    return pv;
};

const getMachineLabel = (batch: any): string => {
    const isEsp = batch.source_type === 'esp';
    const raw = isEsp
        ? `ESP32 RetortLogger (${batch.device_code || 'RT-001'})`
        : (batch.controller?.machine?.machine_name ||
           (batch.controller as any)?.name ||
           batch.controller?.model_type ||
           `Controller #${batch.tn_controller_id || batch.id}`);
    return isEsp
        ? raw
        : raw.replace(/Retort TNS/gi, 'Retort TN').replace(/TNS Controller/gi, 'Retort TN').replace(/^TNS$/i, 'Retort TN');
};

const computeBatchMetrics = (batch: any) => {
    const logs = batch?.log_data || [];
    const temps = logs
        .filter((l: any) => {
            const raw = Math.round(Number(l?.pv ?? l?.actual ?? 0));
            return raw !== 31000 && raw !== 30000 && raw !== -30000;
        })
        .map(normalizePv)
        .filter((pv: number) => pv > 0 && pv < 500);
    const maxPv = temps.length > 0 ? Math.max(...temps) : 0;
    const systemF0 = calculateF0FromLogs(logs);
    const startTime = batch?.start_time ? new Date(batch.start_time) : null;
    const endTime = batch?.end_time ? new Date(batch.end_time) : null;
    const durationMinutes = startTime && endTime
        ? Math.max(1, Math.round((endTime.getTime() - startTime.getTime()) / 60000))
        : null;
    return { logCount: logs.length, maxPv, systemF0, startTime, endTime, durationMinutes };
};

export default function BatchVerificationPanel({ histories = [], groups = [], onDownload }: Props) {
    // Daftar batch yg sudah diverifikasi vs yg tersedia utk dipilih
    const verifiedBatches = useMemo(
        () => histories.filter((h) => getHistoryStatus(h) === 'verified'),
        [histories]
    );
    const availableBatches = useMemo(
        () => histories.filter((h) => Boolean(h.end_time) && getHistoryStatus(h) !== 'verified'),
        [histories]
    );

    // State form verifikasi baru
    const [showCreateForm, setShowCreateForm] = useState<boolean>(false);
    const [batchSearch, setBatchSearch] = useState<string>('');
    const [selectedBatchId, setSelectedBatchId] = useState<string>('');
    const [product, setProduct] = useState<string>('');
    const [batchCode, setBatchCode] = useState<string>('');
    const [scheduledProcess, setScheduledProcess] = useState<string>('');
    const [minF0, setMinF0] = useState<string>('');
    const [targetF0, setTargetF0] = useState<string>('');
    const [deviation, setDeviation] = useState<string>('None');
    const [criterion, setCriterion] = useState<string>('PASS');
    const [groupId, setGroupId] = useState<string>('');
    const [submitting, setSubmitting] = useState<boolean>(false);
    const [successBanner, setSuccessBanner] = useState<string | null>(null);
    const [errors, setErrors] = useState<Record<string, string | undefined>>({});

    // State filter & CRUD Group pada daftar terverifikasi
    const [query, setQuery] = useState<string>('');
    const [groupFilter, setGroupFilter] = useState<'all' | number>('all');
    const [creatingGroup, setCreatingGroup] = useState<boolean>(false);
    const [newGroupName, setNewGroupName] = useState<string>('');
    const [newGroupColor, setNewGroupColor] = useState<string>('#3b82f6');
    const [editingGroup, setEditingGroup] = useState<VerificationGroup | null>(null);
    const [editName, setEditName] = useState<string>('');
    const [editColor, setEditColor] = useState<string>('#3b82f6');

    const filteredAvailableBatches = useMemo(() => {
        const q = batchSearch.trim().toLowerCase();
        if (!q) return availableBatches;
        return availableBatches.filter((h) => {
            const label = `#${h.id} ${getMachineLabel(h)} ${h.start_time ?? ''} ${h.source_type ?? 'tn'}`.toLowerCase();
            return label.includes(q);
        });
    }, [availableBatches, batchSearch]);

    const selectedBatch = useMemo(
        () => availableBatches.find((h) => String(h.id) === selectedBatchId) ?? null,
        [availableBatches, selectedBatchId]
    );

    const selectedMetrics = useMemo(
        () => (selectedBatch ? computeBatchMetrics(selectedBatch) : null),
        [selectedBatch]
    );

    const liveResult =
        selectedMetrics && targetF0.trim() !== ''
            ? compareF0(selectedMetrics.systemF0, Number(targetF0))
            : null;
    const liveFail = liveResult === 'FAIL';
    const effectiveCriterion = liveFail ? 'FAIL' : criterion;

    const filteredVerifiedBatches = useMemo(() => {
        const q = query.trim().toLowerCase();
        return verifiedBatches.filter((h) => {
            if (groupFilter !== 'all' && h.group_id !== groupFilter) return false;
            if (q) {
                const haystack = `${h.id} ${h.product ?? ''} ${h.batch_code ?? ''} ${h.scheduled_process ?? ''} ${getMachineLabel(h)} ${h.verified_by ?? ''}`.toLowerCase();
                if (!haystack.includes(q)) return false;
            }
            return true;
        });
    }, [verifiedBatches, groupFilter, query]);

    const resetForm = () => {
        setSelectedBatchId('');
        setBatchSearch('');
        setProduct('');
        setBatchCode('');
        setScheduledProcess('');
        setMinF0('');
        setTargetF0('');
        setDeviation('None');
        setCriterion('PASS');
        setGroupId(groups.length > 0 ? String(groups[0].id) : '');
        setErrors({});
    };

    const handleOpenForm = () => {
        setSuccessBanner(null);
        if (!showCreateForm) {
            setGroupId((prev) => prev || (groups.length > 0 ? String(groups[0].id) : ''));
        }
        setShowCreateForm((prev) => !prev);
    };

    const handleSubmitVerify = (e: React.FormEvent) => {
        e.preventDefault();
        const nextErrors: Record<string, string | undefined> = {};

        if (!selectedBatch) nextErrors.batch = 'Pilih batch terlebih dahulu';
        if (!product.trim()) nextErrors.product = 'Product belum diisi';
        if (!batchCode.trim()) nextErrors.batchCode = 'Kode batch belum diisi';
        if (!scheduledProcess.trim()) nextErrors.scheduledProcess = 'Scheduled Process belum diisi';
        if (minF0.trim() === '') nextErrors.minF0 = 'Minimum F0 belum diisi';
        if (targetF0.trim() === '') nextErrors.targetF0 = 'Target F0 belum diisi';

        if (Object.keys(nextErrors).length > 0) {
            setErrors(nextErrors);
            return;
        }

        setErrors({});
        setSubmitting(true);

        const targetId = selectedBatch.id;
        router.post(
            route('tn.history.verify', targetId),
            {
                product: product.trim(),
                batch_code: batchCode.trim(),
                scheduled_process: scheduledProcess.trim(),
                min_f0_achieved: Number(minF0),
                target_f0: Number(targetF0),
                process_deviation: deviation,
                sterility_criterion: effectiveCriterion,
                thermal_record: 'VERIFIED',
                group_id: groupId ? Number(groupId) : null,
            },
            {
                preserveScroll: true,
                onSuccess: () => {
                    setSuccessBanner(`Batch #${targetId} berhasil diverifikasi dan masuk ke daftar verifikasi.`);
                    resetForm();
                    setShowCreateForm(false);
                },
                onError: (err) => {
                    const mapped: Record<string, string | undefined> = {};
                    if (err.batch) mapped.batch = err.batch;
                    if (err.product) mapped.product = err.product;
                    if (err.batch_code) mapped.batchCode = err.batch_code;
                    if (err.scheduled_process) mapped.scheduledProcess = err.scheduled_process;
                    if (err.min_f0_achieved) mapped.minF0 = err.min_f0_achieved;
                    if (err.target_f0) mapped.targetF0 = err.target_f0;
                    setErrors(mapped);
                },
                onFinish: () => setSubmitting(false),
            }
        );
    };

    // Group CRUD handlers
    const openGroupEditor = (g: VerificationGroup) => {
        setEditingGroup(g);
        setEditName(g.name);
        setEditColor(g.color);
    };

    const saveGroupRename = () => {
        if (!editingGroup) return;
        router.put(
            route('tn.history-groups.update', editingGroup.id),
            { name: editName, color: editColor },
            { preserveScroll: true, onSuccess: () => setEditingGroup(null) }
        );
    };

    const handleCreateGroup = () => {
        if (!newGroupName.trim()) return;
        router.post(
            route('tn.history-groups.store'),
            { name: newGroupName.trim(), color: newGroupColor },
            {
                preserveScroll: true,
                onSuccess: () => {
                    setCreatingGroup(false);
                    setNewGroupName('');
                    setNewGroupColor('#3b82f6');
                },
            }
        );
    };

    const handleDeleteGroup = (id: number, name: string) => {
        if (confirm(`Hapus group "${name}"? Batch terverifikasi yang memakai group ini akan dilepas dari group.`)) {
            router.delete(route('tn.history-groups.destroy', id), { preserveScroll: true });
            if (groupFilter === id) setGroupFilter('all');
        }
    };

    return (
        <div className="space-y-6">
            {/* Header & Trigger Buat Verifikasi */}
            <Panel>
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2.5">
                            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 border border-emerald-200">
                                <ClipboardCheck size={18} />
                            </span>
                            <div>
                                <h2 className="text-lg font-black tracking-tight text-slate-900">
                                    Verifikasi Batch Sterilisasi
                                </h2>
                                <p className="text-xs font-semibold text-slate-500">
                                    Pilih batch dari riwayat proses yang ingin diverifikasi. Tidak semua batch wajib diverifikasi.
                                </p>
                            </div>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                        <div className="flex items-center gap-2 text-xs font-bold">
                            <span className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-1.5 text-emerald-800">
                                Terverifikasi: <strong>{verifiedBatches.length}</strong>
                            </span>
                            <span className="rounded-xl bg-slate-100 border border-slate-200 px-3 py-1.5 text-slate-700">
                                Tersedia dipilih: <strong>{availableBatches.length}</strong>
                            </span>
                        </div>
                        <button
                            type="button"
                            onClick={handleOpenForm}
                            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 hover:from-yellow-300 hover:to-amber-400 px-4 py-2.5 text-xs font-black text-slate-950 shadow-md transition-all cursor-pointer"
                        >
                            {showCreateForm ? <X size={15} /> : <Plus size={15} />}
                            <span>{showCreateForm ? 'Tutup Form' : 'Verifikasi Batch Baru'}</span>
                        </button>
                    </div>
                </div>

                {successBanner && (
                    <div className="mt-4 flex items-center justify-between gap-3 rounded-2xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-xs font-bold text-emerald-800">
                        <div className="flex items-center gap-2">
                            <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
                            <span>{successBanner}</span>
                        </div>
                        <button
                            type="button"
                            onClick={() => setSuccessBanner(null)}
                            className="rounded-lg p-1 text-emerald-600 hover:bg-emerald-100"
                        >
                            <X size={14} />
                        </button>
                    </div>
                )}
            </Panel>

            {/* Form Pilih Batch & Verifikasi */}
            {showCreateForm && (
                <Panel className="border-blue-200/90 ring-1 ring-blue-100">
                    <div className="mb-5 border-b border-slate-100 pb-4 flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <h3 className="text-lg font-extrabold text-slate-900">
                                Form Verifikasi Batch
                            </h3>
                            <p className="text-xs font-semibold text-slate-500 mt-0.5">
                                Langkah 1: pilih batch dari riwayat proses. Langkah 2: lengkapi data verifikasi dan simpan.
                            </p>
                        </div>
                        <span className="rounded-lg bg-blue-50 border border-blue-200 px-2.5 py-1 text-[11px] font-black text-blue-800">
                            1 Verifikasi = 1 Batch
                        </span>
                    </div>

                    {availableBatches.length === 0 ? (
                        <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-8 text-center text-xs font-bold text-slate-500">
                            Semua batch selesai pada filter sumber saat ini sudah diverifikasi, atau belum ada riwayat proses yang selesai.
                        </div>
                    ) : (
                        <form onSubmit={handleSubmitVerify} noValidate className="space-y-5">
                            {Object.values(errors).some(Boolean) && (
                                <div className="rounded-2xl border border-rose-300 bg-rose-50/90 p-3.5 text-xs text-rose-800 flex items-start gap-2.5">
                                    <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
                                    <div>
                                        <span className="font-extrabold block">Data verifikasi belum lengkap / valid:</span>
                                        <span className="font-medium text-rose-700">
                                            {Object.values(errors).filter(Boolean).join(', ')}.
                                        </span>
                                    </div>
                                </div>
                            )}

                            {/* Langkah 1: Pilih Batch */}
                            <div className="rounded-2xl border border-slate-200 bg-slate-50/80 p-4 space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="text-xs font-black uppercase tracking-wider text-slate-700">
                                        1. Pilih Batch Proses
                                    </label>
                                    <div className="relative w-full sm:w-64">
                                        <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                        <input
                                            type="text"
                                            value={batchSearch}
                                            onChange={(e) => setBatchSearch(e.target.value)}
                                            placeholder="Filter batch (#ID / mesin / tanggal)..."
                                            className="w-full rounded-xl border-slate-300 bg-white pl-8 pr-3 py-1.5 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600"
                                        />
                                    </div>
                                </div>

                                <select
                                    value={selectedBatchId}
                                    onChange={(e) => {
                                        setSelectedBatchId(e.target.value);
                                        if (errors.batch) setErrors((prev) => ({ ...prev, batch: undefined }));
                                    }}
                                    className={`w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2.5 px-3 transition-all ${
                                        errors.batch
                                            ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                            : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                    }`}
                                >
                                    <option value="">— Pilih batch yang akan diverifikasi ({filteredAvailableBatches.length} tersedia) —</option>
                                    {filteredAvailableBatches.map((h) => {
                                        const m = computeBatchMetrics(h);
                                        const sourceTag = h.source_type === 'esp' ? 'ESP Logger' : 'Autonics TN';
                                        const dateText = m.startTime ? m.startTime.toLocaleString('id-ID') : '-';
                                        return (
                                            <option key={h.id} value={String(h.id)}>
                                                {`Batch #${h.id} • ${getMachineLabel(h)} [${sourceTag}] • ${dateText} • ${m.durationMinutes ?? '-'} mnt • Max ${m.maxPv.toFixed(1)}°C • F0 ${m.systemF0.toFixed(2)} min`}
                                            </option>
                                        );
                                    })}
                                </select>
                                {errors.batch && (
                                    <span className="flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                        <AlertCircle size={12} /> {errors.batch}
                                    </span>
                                )}

                                {/* Preview Batch Terpilih */}
                                {selectedBatch && selectedMetrics && (
                                    <div className="mt-3 rounded-2xl border border-blue-200 bg-white p-4">
                                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5 mb-3">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-mono text-xs font-extrabold bg-slate-100 text-slate-800 border border-slate-200 px-2.5 py-0.5 rounded-lg">
                                                    Batch #{selectedBatch.id}
                                                </span>
                                                <span className="text-xs font-black text-slate-900">
                                                    {getMachineLabel(selectedBatch)}
                                                </span>
                                                <span className={`text-[10px] font-black px-2 py-0.5 rounded-md border ${
                                                    selectedBatch.source_type === 'esp'
                                                        ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                                        : 'bg-blue-50 text-blue-800 border-blue-300'
                                                }`}>
                                                    {selectedBatch.source_type === 'esp' ? 'ESP Logger' : 'Autonics TN'}
                                                </span>
                                            </div>
                                            <Link
                                                href={route('historian.show', selectedBatch.id)}
                                                target="_blank"
                                                className="inline-flex items-center gap-1 text-[11px] font-black text-blue-700 hover:underline"
                                            >
                                                <Eye size={12} /> Lihat Grafik & Log
                                            </Link>
                                        </div>
                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                                            <div>
                                                <span className="block text-[10px] font-bold uppercase text-slate-400">Waktu Mulai</span>
                                                <span className="font-mono font-bold text-slate-800">
                                                    {selectedMetrics.startTime ? selectedMetrics.startTime.toLocaleString('id-ID') : '-'}
                                                </span>
                                            </div>
                                            <div>
                                                <span className="block text-[10px] font-bold uppercase text-slate-400">Durasi & Points</span>
                                                <span className="font-mono font-bold text-slate-800">
                                                    {selectedMetrics.durationMinutes ?? '-'} mnt ({selectedMetrics.logCount} pts)
                                                </span>
                                            </div>
                                            <div>
                                                <span className="block text-[10px] font-bold uppercase text-slate-400">Suhu Puncak</span>
                                                <span className="font-mono font-extrabold text-rose-600">
                                                    {selectedMetrics.maxPv.toFixed(1)} °C
                                                </span>
                                            </div>
                                            <div>
                                                <span className="block text-[10px] font-bold uppercase text-slate-400">F0 Sistem (Otomatis)</span>
                                                <div className="flex items-center gap-1.5">
                                                    <span className="font-mono font-black text-blue-700">
                                                        {selectedMetrics.systemF0.toFixed(2)} min
                                                    </span>
                                                    {liveResult && (
                                                        <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-black ${
                                                            liveResult === 'VALID'
                                                                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                                                : 'bg-rose-50 border-rose-200 text-rose-700'
                                                        }`}>
                                                            {liveResult}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Langkah 2: Input Data Verifikasi */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                <label className="block text-xs font-bold text-slate-700">
                                    Product
                                    <input
                                        type="text"
                                        value={product}
                                        placeholder="Masukkan nama produk..."
                                        onChange={(e) => {
                                            setProduct(e.target.value);
                                            if (errors.product) setErrors((prev) => ({ ...prev, product: undefined }));
                                        }}
                                        className={`mt-1 w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2 px-3 transition-all ${
                                            errors.product
                                                ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                                : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                        }`}
                                    />
                                    {errors.product && (
                                        <span className="mt-1 flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                            <AlertCircle size={12} /> {errors.product}
                                        </span>
                                    )}
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Batch Code
                                    <input
                                        type="text"
                                        value={batchCode}
                                        placeholder="Masukkan kode batch unik..."
                                        onChange={(e) => {
                                            setBatchCode(e.target.value);
                                            if (errors.batchCode) setErrors((prev) => ({ ...prev, batchCode: undefined }));
                                        }}
                                        className={`mt-1 w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2 px-3 transition-all ${
                                            errors.batchCode
                                                ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                                : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                        }`}
                                    />
                                    {errors.batchCode && (
                                        <span className="mt-1 flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                            <AlertCircle size={12} /> {errors.batchCode}
                                        </span>
                                    )}
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Scheduled Process
                                    <input
                                        type="text"
                                        value={scheduledProcess}
                                        placeholder="Masukkan scheduled process..."
                                        onChange={(e) => {
                                            setScheduledProcess(e.target.value);
                                            if (errors.scheduledProcess) setErrors((prev) => ({ ...prev, scheduledProcess: undefined }));
                                        }}
                                        className={`mt-1 w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2 px-3 transition-all ${
                                            errors.scheduledProcess
                                                ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                                : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                        }`}
                                    />
                                    {errors.scheduledProcess && (
                                        <span className="mt-1 flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                            <AlertCircle size={12} /> {errors.scheduledProcess}
                                        </span>
                                    )}
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Group (Opsional)
                                    <select
                                        value={groupId}
                                        onChange={(e) => setGroupId(e.target.value)}
                                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600 py-2 px-3"
                                    >
                                        <option value="">— Tanpa Group —</option>
                                        {groups.map((g) => (
                                            <option key={g.id} value={g.id}>{g.name}</option>
                                        ))}
                                    </select>
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Minimum F0
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={minF0}
                                        placeholder="0.00"
                                        onChange={(e) => {
                                            setMinF0(e.target.value);
                                            if (errors.minF0) setErrors((prev) => ({ ...prev, minF0: undefined }));
                                        }}
                                        className={`mt-1 w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2 px-3 transition-all ${
                                            errors.minF0
                                                ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                                : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                        }`}
                                    />
                                    {errors.minF0 && (
                                        <span className="mt-1 flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                            <AlertCircle size={12} /> {errors.minF0}
                                        </span>
                                    )}
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Target F0
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={targetF0}
                                        placeholder="0.00"
                                        onChange={(e) => {
                                            setTargetF0(e.target.value);
                                            if (errors.targetF0) setErrors((prev) => ({ ...prev, targetF0: undefined }));
                                        }}
                                        className={`mt-1 w-full rounded-xl text-xs font-bold text-slate-800 shadow-sm py-2 px-3 transition-all ${
                                            errors.targetF0
                                                ? 'border-2 border-rose-500 bg-rose-50/40 focus:border-rose-600 focus:ring-rose-500'
                                                : 'border border-slate-300 bg-white focus:border-blue-600 focus:ring-blue-600'
                                        }`}
                                    />
                                    {errors.targetF0 && (
                                        <span className="mt-1 flex items-center gap-1 text-[11px] font-extrabold text-rose-600">
                                            <AlertCircle size={12} /> {errors.targetF0}
                                        </span>
                                    )}
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Process Deviation
                                    <select
                                        value={deviation}
                                        onChange={(e) => setDeviation(e.target.value)}
                                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600 py-2 px-3"
                                    >
                                        <option value="None">None</option>
                                        <option value="Minor">Minor</option>
                                        <option value="Major">Major</option>
                                    </select>
                                </label>

                                <label className="block text-xs font-bold text-slate-700">
                                    Sterility Criterion
                                    <select
                                        value={effectiveCriterion}
                                        disabled={liveFail}
                                        onChange={(e) => setCriterion(e.target.value)}
                                        className="mt-1 w-full rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600 py-2 px-3 disabled:opacity-60"
                                    >
                                        <option value="PASS">PASS</option>
                                        <option value="FAIL">FAIL</option>
                                    </select>
                                </label>
                            </div>

                            {liveFail && (
                                <p className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-700">
                                    F0 sistem ({selectedMetrics?.systemF0.toFixed(2)} min) di bawah Target F0 — Sterility criterion otomatis terkunci FAIL.
                                </p>
                            )}

                            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                                <button
                                    type="button"
                                    onClick={() => { resetForm(); setShowCreateForm(false); }}
                                    className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-black text-slate-700 hover:bg-slate-50 transition-colors"
                                >
                                    Batal
                                </button>
                                <button
                                    type="submit"
                                    disabled={submitting}
                                    className="rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black px-6 py-2.5 shadow-md transition-all flex items-center gap-2 cursor-pointer"
                                >
                                    <CheckCircle2 size={15} />
                                    <span>{submitting ? 'Menyimpan...' : 'Simpan Verifikasi Batch'}</span>
                                </button>
                            </div>
                        </form>
                    )}
                </Panel>
            )}

            {/* Pencarian & Manajemen Group (Khusus Verifikasi) */}
            <Panel>
                <div className="flex flex-wrap items-center gap-3">
                    <div className="relative min-w-52 flex-1">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            type="text"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder="Cari product / kode batch / scheduled process / verifikator..."
                            className="w-full rounded-xl border-slate-300 bg-slate-50 pl-9 pr-3 py-2 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600"
                        />
                    </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                    {groups.length > 0 && (
                        <>
                            <button
                                type="button"
                                onClick={() => setGroupFilter('all')}
                                className={`rounded-full border px-3 py-1 text-xs font-black transition-all ${
                                    groupFilter === 'all'
                                        ? 'bg-slate-900 text-white border-slate-900'
                                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                                }`}
                            >
                                Semua Group
                            </button>
                            {groups.map((g) => (
                                <span
                                    key={g.id}
                                    className={`inline-flex items-center gap-1 rounded-full border pl-3 pr-1 py-1 text-xs font-black transition-all ${
                                        groupFilter === g.id
                                            ? 'bg-slate-900 text-white border-slate-900'
                                            : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                                    }`}
                                >
                                    <button
                                        type="button"
                                        onClick={() => setGroupFilter(groupFilter === g.id ? 'all' : g.id)}
                                        className="flex items-center gap-1.5"
                                    >
                                        <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: g.color }} />
                                        {g.name}
                                    </button>
                                    <button
                                        type="button"
                                        title={`Rename ${g.name}`}
                                        onClick={() => openGroupEditor(g)}
                                        className="rounded-full p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 transition-colors"
                                    >
                                        <Pencil size={11} />
                                    </button>
                                    <button
                                        type="button"
                                        title={`Delete ${g.name}`}
                                        onClick={() => handleDeleteGroup(g.id, g.name)}
                                        className="rounded-full p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-100/60 transition-colors"
                                    >
                                        <X size={11} />
                                    </button>
                                </span>
                            ))}
                        </>
                    )}
                    {groups.length < 2 && !creatingGroup && (
                        <button
                            type="button"
                            onClick={() => setCreatingGroup(true)}
                            className="inline-flex items-center gap-1 rounded-full border border-dashed border-slate-400 bg-white px-3 py-1 text-xs font-black text-slate-600 hover:border-blue-500 hover:text-blue-600 hover:bg-blue-50 transition-all"
                        >
                            <Plus size={12} />
                            Create Group
                        </button>
                    )}
                    {groups.length === 0 && !creatingGroup && (
                        <span className="text-xs text-slate-400 font-semibold">
                            Belum ada group. Buat group untuk mengelompokkan batch terverifikasi.
                        </span>
                    )}
                </div>

                {creatingGroup && (
                    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-blue-200 bg-blue-50/30 p-3">
                        <input
                            type="text"
                            value={newGroupName}
                            maxLength={50}
                            placeholder="Nama group baru..."
                            onChange={(e) => setNewGroupName(e.target.value)}
                            className="min-w-40 flex-1 rounded-xl border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600"
                            autoFocus
                        />
                        <input
                            type="color"
                            value={newGroupColor}
                            onChange={(e) => setNewGroupColor(e.target.value)}
                            className="h-9 w-12 cursor-pointer rounded-lg border border-slate-300 bg-white p-1"
                        />
                        <button
                            type="button"
                            onClick={handleCreateGroup}
                            disabled={!newGroupName.trim()}
                            className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-black text-white hover:bg-blue-700 disabled:opacity-50 transition-colors"
                        >
                            Simpan Group
                        </button>
                        <button
                            type="button"
                            onClick={() => { setCreatingGroup(false); setNewGroupName(''); setNewGroupColor('#3b82f6'); }}
                            className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-black text-slate-700 hover:bg-slate-100 transition-colors"
                        >
                            Batal
                        </button>
                        <span className="text-[10px] text-slate-400 font-semibold">Maks. 2 group</span>
                    </div>
                )}

                {editingGroup && (
                    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50 p-3">
                        <input
                            type="text"
                            value={editName}
                            maxLength={50}
                            onChange={(e) => setEditName(e.target.value)}
                            className="min-w-40 flex-1 rounded-xl border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600"
                        />
                        <input
                            type="color"
                            value={editColor}
                            onChange={(e) => setEditColor(e.target.value)}
                            className="h-9 w-12 cursor-pointer rounded-lg border border-slate-300 bg-white p-1"
                        />
                        <button
                            type="button"
                            onClick={saveGroupRename}
                            className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-black text-white hover:bg-slate-700 transition-colors"
                        >
                            Simpan
                        </button>
                        <button
                            type="button"
                            onClick={() => setEditingGroup(null)}
                            className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-black text-slate-700 hover:bg-slate-100 transition-colors"
                        >
                            Batal
                        </button>
                    </div>
                )}
            </Panel>

            {/* Daftar Batch Terverifikasi */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {filteredVerifiedBatches.length === 0 ? (
                    <div className="col-span-full py-16 text-center text-slate-400 font-bold bg-white/95 rounded-3xl border border-slate-200 shadow-sm">
                        <ClipboardCheck className="w-10 h-10 mx-auto mb-2 opacity-30" />
                        <p>Belum ada batch terverifikasi yang cocok dengan filter.</p>
                        {availableBatches.length > 0 && !showCreateForm && (
                            <button
                                type="button"
                                onClick={handleOpenForm}
                                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 px-4 py-2 text-xs font-black text-slate-950 shadow-sm hover:from-yellow-300 hover:to-amber-400 transition-all"
                            >
                                <Plus size={14} /> Verifikasi Batch Sekarang
                            </button>
                        )}
                    </div>
                ) : (
                    filteredVerifiedBatches.map((h) => {
                        const m = computeBatchMetrics(h);
                        const group = groups.find((g) => g.id === h.group_id);
                        const isEsp = h.source_type === 'esp';
                        const isPass = h.sterility_criterion === 'PASS';

                        return (
                            <div
                                key={h.id}
                                className="rounded-3xl border border-emerald-200/90 bg-white shadow-md hover:shadow-xl p-6 transition-all duration-300 flex flex-col justify-between"
                            >
                                <div>
                                    <div className="flex flex-wrap items-center justify-between gap-2 mb-3 border-b border-slate-100 pb-3">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="font-mono text-xs font-extrabold bg-slate-100 text-slate-800 border border-slate-200 px-2.5 py-0.5 rounded-lg">
                                                Batch #{h.id}
                                            </span>
                                            <span className={`text-[10px] font-black px-2 py-0.5 rounded-md border ${
                                                isEsp
                                                    ? 'text-emerald-800 bg-emerald-50 border-emerald-300'
                                                    : 'text-blue-800 bg-blue-50 border-blue-300'
                                            }`}>
                                                {isEsp ? 'ESP Logger' : 'Autonics TN'}
                                            </span>
                                            <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                                                <CheckCircle2 size={11} /> VERIFIED
                                            </span>
                                        </div>
                                        <span className={`text-[10px] font-black px-2 py-0.5 rounded-md border ${
                                            isPass
                                                ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                                : 'bg-rose-100 text-rose-800 border-rose-300'
                                        }`}>
                                            {h.sterility_criterion ?? '-'}
                                        </span>
                                    </div>

                                    <div className="mb-3">
                                        <h4 className="text-base font-black text-slate-900 truncate">
                                            {h.product || '-'}
                                        </h4>
                                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] font-bold text-slate-500">
                                            <span className="font-mono text-slate-700 bg-slate-100 px-2 py-0.5 rounded">
                                                {h.batch_code || '-'}
                                            </span>
                                            {group && (
                                                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-black text-slate-700">
                                                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: group.color }} />
                                                    {group.name}
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="space-y-1.5 text-xs">
                                        <div className="flex items-center justify-between text-slate-600 font-semibold">
                                            <span>Mesin / Controller:</span>
                                            <span className="font-bold text-slate-900 text-right">{getMachineLabel(h)}</span>
                                        </div>
                                        <div className="flex items-center justify-between text-slate-600 font-semibold">
                                            <span>Scheduled Process:</span>
                                            <span className="font-bold text-slate-900 text-right">{h.scheduled_process ?? '-'}</span>
                                        </div>
                                        <div className="flex items-center justify-between text-slate-600 font-semibold">
                                            <span>F0 Sistem / Target:</span>
                                            <span className="font-mono font-bold text-blue-700">
                                                {m.systemF0.toFixed(2)} / {h.target_f0 ?? '-'} min
                                            </span>
                                        </div>
                                        <div className="flex items-center justify-between text-slate-600 font-semibold">
                                            <span>Deviation:</span>
                                            <span className="font-bold text-slate-800">{h.process_deviation ?? '-'}</span>
                                        </div>
                                        <div className="flex items-center justify-between text-slate-600 font-semibold">
                                            <span>Diverifikasi:</span>
                                            <span className="font-bold text-slate-700 text-right">
                                                {h.verified_by ?? '-'}
                                                {h.verified_at ? ` · ${new Date(h.verified_at).toLocaleDateString('id-ID')}` : ''}
                                            </span>
                                        </div>
                                    </div>
                                </div>

                                <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                                    <Link
                                        href={route('historian.show', h.id)}
                                        className="flex-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-black py-2.5 px-3 transition-colors text-center"
                                    >
                                        Lihat Detail
                                    </Link>
                                    <button
                                        type="button"
                                        onClick={() => onDownload(h, 'pdf')}
                                        className="rounded-xl border border-slate-300 hover:bg-slate-50 text-amber-700 p-2.5 transition-colors"
                                        title="Cetak PDF"
                                    >
                                        <FileText size={14} />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => onDownload(h, 'excel')}
                                        className="rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-700 p-2.5 transition-colors"
                                        title="Export Excel"
                                    >
                                        <Download size={14} />
                                    </button>
                                </div>
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
}
