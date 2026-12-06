import React, { ReactNode, useEffect, useMemo, useState } from 'react';
import { Link, router } from '@inertiajs/react';
import axios from 'axios';
import {
    CheckCircle2,
    ClipboardCheck,
    Clock,
    Download,
    Eye,
    FileText,
    History,
    MoreVertical,
    Search,
    Trash2,
} from 'lucide-react';
import ProcessDetailView from './ProcessDetailView';
import BatchVerificationPanel from './BatchVerificationPanel';
import { compareF0, getHistoryStatus } from './historyHelpers';
import { calculateF0FromLogs } from '@/Pages/Tn/retortTelemetry';

const Panel = ({ title, children, className = '' }: { title?: string; children: ReactNode; className?: string }) => (
    <section className={`rounded-3xl border border-slate-200/90 bg-white/95 p-7 shadow-lg backdrop-blur-xl ${className}`}>
        {title && <h3 className="mb-4 text-xl font-extrabold text-slate-900">{title}</h3>}
        {children}
    </section>
);

export interface HistorianListGroup {
    id: number;
    name: string;
    color: string;
}

const normalizePv = (l: any): number => {
    const raw = Number(l?.pv ?? l?.actual ?? 0);
    const dp = Number(l?.decimal_point ?? 0);
    let pv = dp > 0 ? raw / Math.pow(10, dp) : raw;
    if (pv > 300) pv = pv / 10;
    return pv;
};

const getCardVerification = (batch: any, groups: HistorianListGroup[]) => {
    const isVerified = getHistoryStatus(batch) === 'verified';
    const systemF0 = calculateF0FromLogs(batch.log_data || []);
    const f0Result = compareF0(systemF0, batch.target_f0 ?? null) ?? '-';
    return {
        isVerified,
        product: batch.product ?? '-',
        batchCode: batch.batch_code ?? '-',
        groupName: groups.find((g) => g.id === batch.group_id)?.name ?? (batch.group_id ? `#${batch.group_id}` : '-'),
        systemF0,
        f0Result,
        verifiedBy: batch.verified_by ?? '-',
        verifiedAt: batch.verified_at ? new Date(batch.verified_at).toLocaleString('id-ID') : '-',
    };
};

export interface HistorianListProps {
    histories?: any[];
    groups?: HistorianListGroup[];
    currentSource?: 'all' | 'tn' | 'esp';
    initialTab?: 'history' | 'verifikasi';
    tnCount?: number;
    espCount?: number;
}

export default function HistorianList({
    histories = [],
    groups = [],
    currentSource = 'all',
    initialTab = 'history',
    tnCount,
    espCount,
}: HistorianListProps) {
    const [activeTab, setActiveTab] = useState<'history' | 'verifikasi'>(initialTab);
    const [sourceFilter, setSourceFilter] = useState<'all' | 'tn' | 'esp'>(currentSource);
    const [period, setPeriod] = useState<'Semua' | 'Hari' | 'Minggu' | 'Bulan'>('Semua');
    const [customDate, setCustomDate] = useState<string>('');
    const [selectedBatch, setSelectedBatch] = useState<any>(null);
    const [activeMenu, setActiveMenu] = useState<number | null>(null);
    const [query, setQuery] = useState<string>('');

    useEffect(() => {
        setActiveTab(initialTab);
    }, [initialTab]);

    const calculatedTnCount = useMemo(() => {
        return tnCount !== undefined ? tnCount : histories.filter((h) => h.source_type === 'tn' || !h.source_type).length;
    }, [tnCount, histories]);

    const calculatedEspCount = useMemo(() => {
        return espCount !== undefined ? espCount : histories.filter((h) => h.source_type === 'esp').length;
    }, [espCount, histories]);

    const totalAllCount = useMemo(() => calculatedTnCount + calculatedEspCount, [calculatedTnCount, calculatedEspCount]);

    const handleTabChange = (nextTab: 'history' | 'verifikasi') => {
        setActiveTab(nextTab);
        if (typeof window !== 'undefined') {
            const url = new URL(window.location.href);
            if (nextTab === 'verifikasi') {
                url.searchParams.set('tab', 'verifikasi');
            } else {
                url.searchParams.delete('tab');
            }
            window.history.replaceState({}, '', url.toString());
        }
    };

    const handleSourceChange = (newSource: 'all' | 'tn' | 'esp') => {
        setSourceFilter(newSource);
        const params: Record<string, string> = { source: newSource };
        if (activeTab === 'verifikasi') params.tab = 'verifikasi';
        router.get(route('historian.index', params), {}, {
            preserveState: true,
            preserveScroll: true,
            replace: true,
        });
    };

    const sourceFilteredHistories = useMemo(() => {
        if (!histories || histories.length === 0) return [];
        return histories.filter((h) => {
            if (sourceFilter === 'all') return true;
            if (sourceFilter === 'esp') return h.source_type === 'esp';
            if (sourceFilter === 'tn') return h.source_type === 'tn' || !h.source_type;
            return true;
        });
    }, [histories, sourceFilter]);

    const verifiedCount = useMemo(
        () => sourceFilteredHistories.filter((h) => getHistoryStatus(h) === 'verified').length,
        [sourceFilteredHistories]
    );

    const filteredHistories = useMemo(() => {
        const byPeriod = sourceFilteredHistories.filter((h) => {
            const rawDate = h.start_time || h.created_at;
            if (!rawDate) return period === 'Semua' && !customDate;

            const dateStr = typeof rawDate === 'string' ? rawDate.replace(' ', 'T') : rawDate;
            const itemDate = new Date(dateStr);
            if (isNaN(itemDate.getTime())) return period === 'Semua' && !customDate;

            const itemTime = itemDate.getTime();
            const itemYmd = `${itemDate.getFullYear()}-${String(itemDate.getMonth() + 1).padStart(2, '0')}-${String(itemDate.getDate()).padStart(2, '0')}`;

            if (customDate) {
                return itemYmd === customDate;
            }

            if (period === 'Semua') {
                return true;
            }

            const now = new Date();
            const nowTime = now.getTime();
            let maxItemTime = 0;
            let hasRecentData = false;

            for (const item of histories) {
                const r = item.start_time || item.created_at;
                if (r) {
                    const t = new Date(typeof r === 'string' ? r.replace(' ', 'T') : r).getTime();
                    if (!isNaN(t)) {
                        if (t > maxItemTime) maxItemTime = t;
                        if (t >= nowTime - 30 * 24 * 60 * 60 * 1000) {
                            hasRecentData = true;
                        }
                    }
                }
            }

            const refDate = hasRecentData ? now : (maxItemTime > 0 ? new Date(maxItemTime) : now);
            const refTime = refDate.getTime();

            if (period === 'Hari') {
                const isSameCalendarDay =
                    itemDate.getFullYear() === refDate.getFullYear() &&
                    itemDate.getMonth() === refDate.getMonth() &&
                    itemDate.getDate() === refDate.getDate();
                const within24h = itemTime >= refTime - 24 * 60 * 60 * 1000 && itemTime <= refTime + 60 * 60 * 1000;
                return isSameCalendarDay || within24h;
            }

            if (period === 'Minggu') {
                const sevenDaysAgo = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - 7, 0, 0, 0).getTime();
                return itemTime >= sevenDaysAgo && itemTime <= refTime + 24 * 60 * 60 * 1000;
            }

            if (period === 'Bulan') {
                const isSameMonth =
                    itemDate.getFullYear() === refDate.getFullYear() &&
                    itemDate.getMonth() === refDate.getMonth();
                const thirtyDaysAgo = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - 30, 0, 0, 0).getTime();
                return isSameMonth || (itemTime >= thirtyDaysAgo && itemTime <= refTime + 24 * 60 * 60 * 1000);
            }

            return true;
        });

        const q = query.trim().toLowerCase();
        if (!q) return byPeriod;
        return byPeriod.filter((h) => {
            const machine = h.source_type === 'esp'
                ? `ESP32 RetortLogger ${h.device_code || 'RT-001'}`
                : (h.controller?.machine?.machine_name || (h.controller as any)?.name || h.controller?.model_type || '');
            const haystack = `#${h.id} batch ${h.id} ${machine} ${h.product ?? ''} ${h.batch_code ?? ''}`.toLowerCase();
            return haystack.includes(q);
        });
    }, [sourceFilteredHistories, histories, period, customDate, query]);

    const formatValue = (val: number | undefined, dp: number = 0) => {
        if (val === undefined || val === 31000 || val === 30000 || val === -30000) return '-';
        let num = Number(val);
        if (dp > 0) num = num / Math.pow(10, dp);
        else if (num > 300) num = num / 10;
        return num.toFixed(Math.max(1, dp)).replace('.', ',');
    };

    const getChronologicalLogs = (batch: any) => {
        return [...(batch.log_data || [])].sort((a: any, b: any) => {
            return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
        });
    };

    const handleDownload = (batch: any, format: 'excel' | 'pdf') => {
        const logs = getChronologicalLogs(batch);
        if (!logs.length) {
            alert('Tidak ada data point pada batch ini.');
            return;
        }

        const rows = logs.map((log: any) => [
            new Date(log.created_at).toLocaleTimeString(),
            formatValue(log.pv ?? log.actual, log.decimal_point),
            formatValue(log.sv ?? log.setting, log.decimal_point),
        ]);

        const v = getCardVerification(batch, groups);
        const isEsp = batch.source_type === 'esp';
        const rawReportMachine = isEsp
            ? `ESP32 RetortLogger (${batch.device_code || 'RT-001'})`
            : (batch.controller?.machine?.machine_name || (batch.controller as any)?.name || batch.controller?.model_type || 'Retort TN');
        const reportMachine = isEsp
            ? rawReportMachine
            : rawReportMachine.replace(/Retort TNS/gi, 'Retort TN').replace(/TNS Controller/gi, 'Retort TN').replace(/^TNS$/i, 'Retort TN');
        const title = `Batch Log Report: ${reportMachine}`;

        if (format === 'excel') {
            const verifyTableRows = v.isVerified
                ? `
                    <table border="1">
                        <tr><td class="lbl">Status Verifikasi</td><td>VERIFIED</td><td class="lbl">Product</td><td>${v.product}</td></tr>
                        <tr><td class="lbl">Batch</td><td>${v.batchCode}</td><td class="lbl">Group</td><td>${v.groupName}</td></tr>
                        <tr><td class="lbl">F0 Sistem</td><td>${v.systemF0.toFixed(2)} min</td><td class="lbl">Hasil F0</td><td>${v.f0Result}</td></tr>
                        <tr><td class="lbl">Diverifikasi Oleh</td><td>${v.verifiedBy}</td><td class="lbl">Diverifikasi Tanggal</td><td>${v.verifiedAt}</td></tr>
                    </table>
                `
                : `
                    <table border="1">
                        <tr><td class="lbl">F0 Sistem</td><td>${v.systemF0.toFixed(2)} min</td><td class="lbl">Data Points</td><td>${logs.length}</td></tr>
                    </table>
                `;

            const excelTemplate = `
                <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
                <head>
                    <meta charset="utf-8">
                    <style>
                        body { font-family: "Segoe UI", Arial, sans-serif; font-size: 11px; }
                        table { border-collapse: collapse; width: 100%; margin-bottom: 16px; }
                        th, td { border: 1px solid #cbd5e1; padding: 6px 8px; }
                        .h { background: #1e3a5f; color: #ffffff; font-weight: bold; }
                        .lbl { background: #f1f5f9; color: #1e3a5f; font-weight: bold; width: 25%; }
                        .num { text-align: right; }
                    </style>
                </head>
                <body>
                    <h2 style="color: #1e3a5f; margin-bottom: 4px;">${title}</h2>
                    <p style="color: #475569; margin-top: 0;">Start: ${new Date(batch.start_time).toLocaleString()} | End: ${batch.end_time ? new Date(batch.end_time).toLocaleString() : '-'}</p>
                    ${verifyTableRows}
                    <table border="1">
                        <thead>
                            <tr class="h"><th>Time</th><th>PV (&deg;C)</th><th>SV (&deg;C)</th></tr>
                        </thead>
                        <tbody>
                            ${rows.map((r: any) => `<tr><td style="text-align: center;">${r[0]}</td><td class="num">${r[1]}</td><td class="num">${r[2]}</td></tr>`).join('')}
                        </tbody>
                    </table>
                </body>
                </html>
            `;
            const blob = new Blob([excelTemplate], { type: 'application/vnd.ms-excel;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.setAttribute('download', `batch_${batch.id}_log.xls`);
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
        } else if (format === 'pdf') {
            const verifyPdfRows = v.isVerified
                ? `
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Status Verifikasi</td><td>VERIFIED</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Product</td><td>${v.product}</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Batch</td><td>${v.batchCode}</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Group</td><td>${v.groupName}</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Hasil F0</td><td>${v.f0Result}</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Diverifikasi Oleh</td><td>${v.verifiedBy}</td></tr>
                    <tr><td style="background: #f1f5f9; font-weight: bold;">Diverifikasi Tanggal</td><td>${v.verifiedAt}</td></tr>
                `
                : '';

            const htmlContent = `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <title>${title}</title>
                    <style>
                        @page { size: A4 portrait; margin: 10mm 12mm 12mm 12mm; }
                        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 20px; font-size: 11px; color: #1e293b; }
                        table { width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 11px; }
                        th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
                        th { background-color: #1e3a5f; color: #ffffff; }
                        .num { text-align: right; font-family: monospace; }
                    </style>
                </head>
                <body>
                    <h2 style="color: #1e3a5f; margin-bottom: 6px;">${title}</h2>
                    <table style="width: 100%; margin-bottom: 15px;">
                        <tr><td style="background: #f1f5f9; font-weight: bold; width: 25%;">Waktu Mulai</td><td>${new Date(batch.start_time).toLocaleString('id-ID')}</td></tr>
                        <tr><td style="background: #f1f5f9; font-weight: bold;">Waktu Selesai</td><td>${batch.end_time ? new Date(batch.end_time).toLocaleString('id-ID') : 'Sedang Berjalan'}</td></tr>
                        <tr><td style="background: #f1f5f9; font-weight: bold;">F0 Sistem</td><td>${v.systemF0.toFixed(2)} min</td></tr>
                        ${verifyPdfRows}
                    </table>
                    <table>
                        <thead>
                            <tr><th>Time</th><th class="num">PV (&deg;C)</th><th class="num">SV (&deg;C)</th></tr>
                        </thead>
                        <tbody>
                            ${rows.map((r: any) => `<tr><td style="text-align: center;">${r[0]}</td><td class="num">${r[1]}</td><td class="num">${r[2]}</td></tr>`).join('')}
                        </tbody>
                    </table>
                </body>
                </html>
            `;

            const fallbackPrint = () => {
                const printWindow = window.open('', '_blank');
                if (printWindow) {
                    printWindow.document.write(htmlContent);
                    printWindow.document.close();
                    printWindow.focus();
                    setTimeout(() => {
                        printWindow.print();
                        printWindow.close();
                    }, 500);
                }
            };

            axios.post(`/historian/${batch.id}/export-pdf`, { html: htmlContent }, { responseType: 'blob' })
                .then((res) => {
                    const blob = new Blob([res.data], { type: 'application/pdf' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.setAttribute('download', `batch_${batch.id}_log.pdf`);
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                    URL.revokeObjectURL(url);
                })
                .catch(() => {
                    fallbackPrint();
                });
        }
    };

    const handleDelete = (id: number) => {
        if (confirm('Apakah Anda yakin ingin menghapus riwayat proses ini?')) {
            router.delete(route('tn.history.destroy', id));
        }
    };

    useEffect(() => {
        const closeMenu = () => setActiveMenu(null);
        window.addEventListener('click', closeMenu);
        return () => window.removeEventListener('click', closeMenu);
    }, []);

    if (selectedBatch) {
        return (
            <ProcessDetailView
                batch={selectedBatch}
                onBack={() => setSelectedBatch(null)}
                groups={groups}
            />
        );
    }

    return (
        <div className="space-y-6">
            {/* Sub-Menu Tabs: Riwayat Proses vs Verifikasi Batch */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/90 pb-3">
                <div className="flex flex-wrap items-center gap-2.5">
                    <button
                        type="button"
                        onClick={() => handleTabChange('history')}
                        className={`inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-xs font-black transition-all shadow-sm cursor-pointer ${
                            activeTab === 'history'
                                ? 'bg-gradient-to-r from-amber-400 to-yellow-500 text-slate-950 shadow-md border-none'
                                : 'bg-white text-slate-700 border border-slate-200 hover:bg-blue-50 hover:text-blue-800'
                        }`}
                    >
                        <History size={15} />
                        <span>Riwayat Proses</span>
                        <span className={`px-2 py-0.5 text-[10px] rounded-md font-extrabold ${
                            activeTab === 'history' ? 'bg-slate-950/15 text-slate-950' : 'bg-slate-100 text-slate-600'
                        }`}>
                            {sourceFilteredHistories.length}
                        </span>
                    </button>

                    <button
                        type="button"
                        onClick={() => handleTabChange('verifikasi')}
                        className={`inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-xs font-black transition-all shadow-sm cursor-pointer ${
                            activeTab === 'verifikasi'
                                ? 'bg-blue-700 text-white shadow-md border-none'
                                : 'bg-white text-slate-700 border border-slate-200 hover:bg-blue-50 hover:text-blue-800'
                        }`}
                    >
                        <ClipboardCheck size={15} />
                        <span>Verifikasi Batch</span>
                        <span className={`px-2 py-0.5 text-[10px] rounded-md font-extrabold ${
                            activeTab === 'verifikasi' ? 'bg-blue-900/60 text-blue-100' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        }`}>
                            {verifiedCount}
                        </span>
                    </button>
                </div>
            </div>

            {/* Source Switcher Header Panel (dipakai bersama kedua tab) */}
            <Panel>
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2">
                            <h2 className="text-lg font-black tracking-tight text-slate-900">
                                Filter Sumber Riwayat Proses
                            </h2>
                            <span className="rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-[10px] font-black text-slate-600">
                                SCADA Historian
                            </span>
                        </div>
                        <p className="text-xs font-semibold text-slate-500 mt-1">
                            Pilih sumber riwayat: Autonics TN (RS-485 Modbus) atau ESP32 RetortLogger (WiFi/MQTT).
                        </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-slate-100/90 p-1.5 border border-slate-200 shadow-inner">
                        <button
                            type="button"
                            onClick={() => handleSourceChange('all')}
                            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-black transition-all ${
                                sourceFilter === 'all'
                                    ? 'bg-slate-900 text-white shadow-sm'
                                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
                            }`}
                        >
                            <span>Semua Sumber</span>
                            <span className={`px-2 py-0.5 text-[10px] rounded-md font-bold ${sourceFilter === 'all' ? 'bg-slate-800 text-slate-200' : 'bg-slate-200 text-slate-700'}`}>
                                {totalAllCount}
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => handleSourceChange('tn')}
                            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-black transition-all ${
                                sourceFilter === 'tn'
                                    ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                                    : 'text-slate-600 hover:text-blue-900 hover:bg-blue-50'
                            }`}
                        >
                            <span>Autonics TN (RS-485)</span>
                            <span className={`px-2 py-0.5 text-[10px] rounded-md font-bold ${sourceFilter === 'tn' ? 'bg-blue-700 text-white' : 'bg-blue-100 text-blue-800'}`}>
                                {calculatedTnCount}
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => handleSourceChange('esp')}
                            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-black transition-all ${
                                sourceFilter === 'esp'
                                    ? 'bg-emerald-600 text-white shadow-sm shadow-emerald-500/20'
                                    : 'text-slate-600 hover:text-emerald-900 hover:bg-emerald-50'
                            }`}
                        >
                            <span>ESP32 Logger (WiFi/MQTT)</span>
                            <span className={`px-2 py-0.5 text-[10px] rounded-md font-bold ${sourceFilter === 'esp' ? 'bg-emerald-700 text-white' : 'bg-emerald-100 text-emerald-800'}`}>
                                {calculatedEspCount}
                            </span>
                        </button>
                    </div>
                </div>
            </Panel>

            {activeTab === 'verifikasi' ? (
                <BatchVerificationPanel
                    histories={sourceFilteredHistories}
                    groups={groups}
                    onDownload={handleDownload}
                />
            ) : (
                <>
                    {/* Filter Periode, Tanggal Kustom & Pencarian */}
                    <Panel>
                        <div className="flex flex-wrap items-end justify-between gap-4">
                            <div>
                                <label className="mb-1.5 block text-xs font-black uppercase tracking-wider text-slate-700">
                                    Filter Periode
                                </label>
                                <div className="flex gap-1.5 rounded-2xl bg-slate-100 p-1.5 border border-slate-200">
                                    {['Semua', 'Hari', 'Minggu', 'Bulan'].map((x) => (
                                        <button
                                            key={x}
                                            type="button"
                                            onClick={() => { setPeriod(x as any); setCustomDate(''); }}
                                            className={`rounded-xl px-4 py-2 text-xs font-black transition-all ${
                                                period === x && !customDate
                                                    ? 'bg-gradient-to-r from-amber-400 to-yellow-500 text-slate-950 shadow-sm'
                                                    : 'text-slate-600 hover:text-slate-900'
                                            }`}
                                        >
                                            {x}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="flex flex-wrap items-end gap-3 flex-1 justify-end">
                                <div className="min-w-48 flex-1 max-w-xs">
                                    <label className="mb-1.5 block text-xs font-black uppercase tracking-wider text-slate-700">
                                        Cari Riwayat
                                    </label>
                                    <div className="relative">
                                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                        <input
                                            type="text"
                                            value={query}
                                            onChange={(e) => setQuery(e.target.value)}
                                            placeholder="Cari #ID / mesin / produk..."
                                            className="w-full rounded-xl border-slate-300 bg-slate-50 pl-9 pr-3 py-2 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600"
                                        />
                                    </div>
                                </div>

                                <div className="flex items-center gap-2">
                                    <div>
                                        <label className="mb-1.5 block text-xs font-black uppercase tracking-wider text-slate-700">
                                            Tanggal Kustom
                                        </label>
                                        <input
                                            type="date"
                                            value={customDate}
                                            onChange={(e) => setCustomDate(e.target.value)}
                                            className="rounded-xl border-slate-300 bg-slate-50 text-xs font-bold text-slate-800 shadow-sm focus:border-blue-600 focus:ring-blue-600 py-2 px-3"
                                        />
                                    </div>
                                    {customDate && (
                                        <button
                                            type="button"
                                            onClick={() => setCustomDate('')}
                                            className="mt-6 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 transition-colors shadow-sm"
                                        >
                                            Reset
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    </Panel>

                    {/* Batch Cards Grid (Bersih tanpa alert/status UNVERIFIED) */}
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                        {filteredHistories.length === 0 ? (
                            <div className="col-span-full py-16 text-center text-slate-400 font-bold bg-white/95 rounded-3xl border border-slate-200 shadow-sm">
                                <Clock className="w-10 h-10 mx-auto mb-2 opacity-30" />
                                Tidak ada riwayat proses yang cocok dengan filter.
                            </div>
                        ) : (
                            filteredHistories.map((h: any) => {
                                const startTime = new Date(h.start_time);
                                const endTime = h.end_time ? new Date(h.end_time) : null;
                                const durationMinutes = endTime
                                    ? Math.round((endTime.getTime() - startTime.getTime()) / 60000)
                                    : null;
                                const logCount = h.log_data?.length || 0;
                                const logs = h.log_data || [];
                                const maxPv = logs.length > 0 ? Math.max(...logs.map(normalizePv)) : 0;
                                const isEsp = h.source_type === 'esp';
                                const rawMachineName = isEsp
                                    ? `ESP32 RetortLogger (${h.device_code || 'RT-001'})`
                                    : (h.controller?.machine?.machine_name || (h.controller as any)?.name || h.controller?.model_type || `Controller #${h.tn_controller_id}`);
                                const machineName = isEsp
                                    ? rawMachineName
                                    : rawMachineName.replace(/Retort TNS/gi, 'Retort TN').replace(/TNS Controller/gi, 'Retort TN').replace(/^TNS$/i, 'Retort TN');
                                const isVerified = getHistoryStatus(h) === 'verified';

                                return (
                                    <div
                                        key={h.id}
                                        className="relative rounded-3xl border border-slate-200 bg-white shadow-md hover:shadow-xl p-6 transition-all duration-300 flex flex-col justify-between"
                                    >
                                        <div>
                                            <div className="flex items-center justify-between mb-3 border-b border-slate-100 pb-3">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <span className="font-mono text-xs font-extrabold bg-slate-100 text-slate-800 border border-slate-200 px-2.5 py-0.5 rounded-lg">
                                                        Batch #{h.id}
                                                    </span>
                                                    {isEsp ? (
                                                        <span className="flex items-center gap-1 text-[10px] font-black text-emerald-800 bg-emerald-50 border border-emerald-300 px-2 py-0.5 rounded-md">
                                                            ESP Logger
                                                        </span>
                                                    ) : (
                                                        <span className="flex items-center gap-1 text-[10px] font-black text-blue-800 bg-blue-50 border border-blue-300 px-2 py-0.5 rounded-md">
                                                            Autonics TN
                                                        </span>
                                                    )}
                                                    {isVerified && (
                                                        <span
                                                            title={`by ${h.verified_by ?? '-'} · ${h.verified_at ? new Date(h.verified_at).toLocaleString('id-ID') : '-'}`}
                                                            className="flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md"
                                                        >
                                                            <CheckCircle2 size={11} /> VERIFIED
                                                        </span>
                                                    )}
                                                </div>

                                                {/* Action Dropdown */}
                                                <div className="relative">
                                                    <button
                                                        type="button"
                                                        onClick={(e) => { e.stopPropagation(); setActiveMenu(activeMenu === h.id ? null : h.id); }}
                                                        className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
                                                    >
                                                        <MoreVertical size={16} />
                                                    </button>
                                                    {activeMenu === h.id && (
                                                        <div className="absolute right-0 mt-1 w-44 rounded-2xl bg-white p-1.5 shadow-xl border border-slate-200 z-50 animate-in fade-in">
                                                            <Link
                                                                href={route('historian.show', h.id)}
                                                                onClick={() => setActiveMenu(null)}
                                                                className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left"
                                                            >
                                                                <Eye size={14} className="text-blue-600" /> Lihat Detail Log
                                                            </Link>

                                                            <button
                                                                type="button"
                                                                onClick={() => { handleDownload(h, 'pdf'); setActiveMenu(null); }}
                                                                className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left"
                                                            >
                                                                <FileText size={14} className="text-amber-600" /> Cetak PDF
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => { handleDelete(h.id); setActiveMenu(null); }}
                                                                className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 transition-colors text-left border-t border-slate-100 mt-1"
                                                            >
                                                                <Trash2 size={14} /> Hapus Log
                                                            </button>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>

                                            <div className="space-y-2 text-xs">
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Mesin / Controller:</span>
                                                    <span className="font-bold text-slate-900">{machineName}</span>
                                                </div>
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Waktu Mulai:</span>
                                                    <span className="font-mono text-slate-900 font-bold">{startTime.toLocaleString('id-ID')}</span>
                                                </div>
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Waktu Selesai:</span>
                                                    <span className="font-mono text-slate-900 font-bold">{endTime ? endTime.toLocaleString('id-ID') : '--'}</span>
                                                </div>
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Durasi:</span>
                                                    <span className="font-mono text-blue-700 font-bold">{durationMinutes !== null ? `${durationMinutes} Menit` : '--'}</span>
                                                </div>
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Suhu Puncak (Max PV):</span>
                                                    <span className="font-mono text-rose-600 font-bold">{maxPv > 0 ? `${maxPv.toFixed(1)} °C` : '--'}</span>
                                                </div>
                                                <div className="flex items-center justify-between text-slate-600 font-semibold">
                                                    <span>Data Points:</span>
                                                    <span className="font-mono text-slate-700 font-bold">{logCount} points</span>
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
                                                onClick={() => handleDownload(h, 'excel')}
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
                </>
            )}
        </div>
    );
}
