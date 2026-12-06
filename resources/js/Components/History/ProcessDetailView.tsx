import React, { useState, useEffect, useMemo } from 'react';
import { Link } from '@inertiajs/react';
import axios from 'axios';
import {
    ChevronLeft,
    ChevronDown,
    Download,
    FileText,
    FileSpreadsheet,
    Printer,
    Eye,
    Loader2,
    CheckCircle2,
} from 'lucide-react';
import RetortThermalChart from '@/Components/Tn/RetortThermalChart';
import { calculateF0FromLogs } from '@/Pages/Tn/retortTelemetry';
import { compareF0 } from './historyHelpers';

export interface ProcessBatchItem {
    id: number;
    source_type?: 'tn' | 'esp';
    device_code?: string | null;
    tn_controller_id?: number;
    start_time: string;
    end_time?: string | null;
    log_data?: any[];
    verification_status?: string;
    product?: string | null;
    batch_code?: string | null;
    scheduled_process?: string | null;
    min_f0_achieved?: number | null;
    target_f0?: number | null;
    process_deviation?: string | null;
    sterility_criterion?: string | null;
    thermal_record?: string | null;
    group_id?: number | null;
    verified_by?: string | null;
    verified_at?: string | null;
    controller?: {
        id?: number;
        model_type?: string;
        machine?: {
            machine_name?: string;
        };
    };
}

interface Props {
    batch: ProcessBatchItem;
    onBack: () => void;
    groups?: { id: number; name: string; color: string }[];
}

export default function ProcessDetailView({ batch, onBack, groups = [] }: Props) {
    const [tablePage, setTablePage] = useState<number>(1);
    const [pageSize, setPageSize] = useState<number>(50);
    const [showDownloadMenu, setShowDownloadMenu] = useState<boolean>(false);

    useEffect(() => {
        const closeMenu = () => setShowDownloadMenu(false);
        window.addEventListener('click', closeMenu);
        return () => window.removeEventListener('click', closeMenu);
    }, []);

    const logs = useMemo(() => {
        return [...(batch.log_data || [])].sort(
            (a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
        );
    }, [batch.log_data]);

    const startTime = new Date(batch.start_time);
    const endTime = batch.end_time ? new Date(batch.end_time) : null;
    const durationMinutes = endTime
        ? Math.max(1, Math.round((endTime.getTime() - startTime.getTime()) / 60000))
        : null;

    const timeRangeStr = `${startTime.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} - ${
        endTime ? endTime.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : 'Sedang Berjalan'
    }`;

    const isEsp = batch.source_type === 'esp';
    const rawMachineTitle = isEsp
        ? `ESP32 RetortLogger (${batch.device_code || 'RT-001'})`
        : (batch.controller?.machine?.machine_name ||
           (batch.controller as any)?.name ||
           batch.controller?.model_type ||
           `Controller #${batch.tn_controller_id || batch.id}`);
    const machineTitle = isEsp
        ? rawMachineTitle
        : rawMachineTitle.replace(/Retort TNS/gi, 'TN').replace(/TNS Controller/gi, 'TN').replace(/^TNS$/i, 'TN');

    // Normalisasi PV/SV/MV konsisten (tolak sensor error 31000/30000/-30000, TN MV 0..1000 -> 0..100%)
    const normalizeTemp = (raw: any, dpRaw: any): number | null => {
        const num = Number(raw ?? 0);
        const intVal = Math.round(num);
        if (!Number.isFinite(num) || intVal === 31000 || intVal === 30000 || intVal === -30000) return null;
        const dp = Math.max(0, Math.min(3, Math.trunc(Number(dpRaw ?? 0) || 0)));
        let v = dp > 0 ? num / Math.pow(10, dp) : num;
        if (v > 300) v /= 10.0;
        return v;
    };

    const normalizeMvPercent = (l: any): number => {
        const rawMv = Number(l.heating_mv ?? l.mv ?? 0);
        if (!Number.isFinite(rawMv)) return 0;
        const pct = isEsp ? rawMv : rawMv / 10.0;
        return Math.max(0, Math.min(100, pct));
    };

    // Target SV detection from logs (scaled by decimal_point)
    const targetSv = useMemo(() => {
        if (!logs.length) return 121.0;
        const last = logs[logs.length - 1];
        const val = normalizeTemp(last.sv ?? last.setting ?? 121.0, last.decimal_point);
        return val !== null && val > 40 ? val : 121.0;
    }, [logs]);

    // Pagination for logs table
    const totalRows = logs.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
    const paginatedLogs = useMemo(() => {
        const start = (tablePage - 1) * pageSize;
        return logs.slice(start, start + pageSize);
    }, [logs, tablePage, pageSize]);

    // Helper to generate a high-resolution, crystal-clear thermal chart image for PDF export
    const generateThermalChartDataUrl = (): string => {
        // Check if on-screen canvas is available and ready
        const screenCanvas = document.getElementById('retortThermalChartCanvas') as HTMLCanvasElement | null;
        if (screenCanvas && screenCanvas.width > 0 && screenCanvas.height > 0) {
            try {
                return screenCanvas.toDataURL('image/png');
            } catch (e) {
                console.warn('Cannot export screen canvas, using generator', e);
            }
        }

        const canvas = document.createElement('canvas');
        const width = 1200;
        const height = 440;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return '';

        // Solid clean white background (prevents dark artifacts on PDF print)
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);

        const padding = { top: 45, right: 65, bottom: 55, left: 65 };
        const plotW = width - padding.left - padding.right;
        const plotH = height - padding.top - padding.bottom;

        // Y scale: 0 to 140 °C (industrial autoclave range)
        const minY = 0;
        const maxY = 140;

        const getY = (temp: number) => {
            const clamped = Math.max(minY, Math.min(maxY, temp));
            return padding.top + (1 - (clamped - minY) / (maxY - minY)) * plotH;
        };

        const count = Math.max(logs.length, 2);
        const getX = (idx: number) => {
            return padding.left + (idx / (count - 1)) * plotW;
        };

        // 1. Draw Grid Lines & Y-axis labels
        ctx.lineWidth = 1;
        for (let t = minY; t <= maxY; t += 20) {
            const y = getY(t);
            ctx.strokeStyle = t === 120 ? '#cbd5e1' : '#e2e8f0';
            ctx.beginPath();
            ctx.moveTo(padding.left, y);
            ctx.lineTo(padding.left + plotW, y);
            ctx.stroke();

            // Left Y label (Temperature in °C)
            ctx.fillStyle = '#1e3a5f';
            ctx.font = 'bold 12px "Segoe UI", sans-serif';
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            ctx.fillText(`${t}°C`, padding.left - 10, y);

            // Right Y label (Heating Output in %)
            const mvVal = Math.round((t / maxY) * 100);
            ctx.fillStyle = '#94a3b8';
            ctx.font = '11px "Segoe UI", sans-serif';
            ctx.textAlign = 'left';
            ctx.fillText(`${mvVal}%`, padding.left + plotW + 10, y);
        }

        // Minor grid lines (every 10 °C)
        ctx.strokeStyle = '#f8fafc';
        for (let t = minY + 10; t < maxY; t += 20) {
            const y = getY(t);
            ctx.beginPath();
            ctx.moveTo(padding.left, y);
            ctx.lineTo(padding.left + plotW, y);
            ctx.stroke();
        }

        // 2. Parse temperatures
        const pvPoints: number[] = [];
        const mvPoints: number[] = [];
        let maxPv = 0;
        let maxPvIdx = 0;

        logs.forEach((l, i) => {
            const pv = normalizeTemp(l.pv ?? l.actual ?? 0, l.decimal_point) ?? 0;
            pvPoints.push(pv);
            if (pv > maxPv) {
                maxPv = pv;
                maxPvIdx = i;
            }

            mvPoints.push(normalizeMvPercent(l));
        });

        // 3. Draw Target SV Line (Dashed Amber)
        const svY = getY(targetSv);
        ctx.save();
        ctx.setLineDash([8, 6]);
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(padding.left, svY);
        ctx.lineTo(padding.left + plotW, svY);
        ctx.stroke();
        ctx.restore();

        // SV Label Tag
        ctx.fillStyle = '#fef3c7';
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (typeof (ctx as any).roundRect === 'function') {
            (ctx as any).roundRect(padding.left + plotW - 95, svY - 12, 90, 22, 4);
        } else {
            ctx.rect(padding.left + plotW - 95, svY - 12, 90, 22);
        }
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#b45309';
        ctx.font = 'bold 11px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`SV: ${targetSv.toFixed(1)}°C`, padding.left + plotW - 50, svY);

        // 4. Draw MV Area / Line
        if (mvPoints.some(v => v > 0)) {
            ctx.save();
            ctx.strokeStyle = '#f97316';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            mvPoints.forEach((mv, i) => {
                const x = getX(i);
                const y = padding.top + (1 - mv / 100) * plotH;
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
            ctx.restore();
        }

        // 5. Draw Actual PV Area & Line
        if (pvPoints.length > 0) {
            const grad = ctx.createLinearGradient(0, padding.top, 0, padding.top + plotH);
            grad.addColorStop(0, 'rgba(37, 99, 235, 0.22)');
            grad.addColorStop(0.8, 'rgba(37, 99, 235, 0.04)');
            grad.addColorStop(1, 'rgba(37, 99, 235, 0.0)');

            ctx.save();
            ctx.beginPath();
            ctx.moveTo(getX(0), padding.top + plotH);
            pvPoints.forEach((pv, i) => {
                ctx.lineTo(getX(i), getY(pv));
            });
            ctx.lineTo(getX(pvPoints.length - 1), padding.top + plotH);
            ctx.closePath();
            ctx.fillStyle = grad;
            ctx.fill();
            ctx.restore();

            ctx.save();
            ctx.strokeStyle = '#1d4ed8';
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            ctx.beginPath();
            pvPoints.forEach((pv, i) => {
                const x = getX(i);
                const y = getY(pv);
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
            ctx.restore();

            if (maxPv > 0) {
                const peakX = getX(maxPvIdx);
                const peakY = getY(maxPv);

                ctx.beginPath();
                ctx.arc(peakX, peakY, 5, 0, 2 * Math.PI);
                ctx.fillStyle = '#dc2626';
                ctx.fill();
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 2;
                ctx.stroke();

                ctx.fillStyle = '#1e293b';
                ctx.beginPath();
                if (typeof (ctx as any).roundRect === 'function') {
                    (ctx as any).roundRect(peakX - 45, peakY - 26, 90, 20, 4);
                } else {
                    ctx.rect(peakX - 45, peakY - 26, 90, 20);
                }
                ctx.fill();
                ctx.fillStyle = '#ffffff';
                ctx.font = 'bold 10px "Segoe UI", sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(`Peak: ${maxPv.toFixed(1)}°C`, peakX, peakY - 16);
            }
        }

        // 6. X-Axis Time Labels
        const stepInterval = Math.max(1, Math.floor(count / 6));
        ctx.fillStyle = '#64748b';
        ctx.font = '10px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        for (let i = 0; i < count; i += stepInterval) {
            const x = getX(i);
            const l = logs[i];
            const timeLabel = l?.created_at ? new Date(l.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : `+${i}s`;
            ctx.fillText(timeLabel, x, padding.top + plotH + 8);
        }
        if (count > 1) {
            const lastL = logs[count - 1];
            const lastTime = lastL?.created_at ? new Date(lastL.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : `End`;
            ctx.fillText(lastTime, padding.left + plotW, padding.top + plotH + 8);
        }

        // 7. Outer Border
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(padding.left, padding.top, plotW, plotH);

        // 8. Legend Header
        ctx.fillStyle = '#1e3a5f';
        ctx.font = 'bold 13px "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('PROFIL TERMAL STERILISASI', padding.left, 22);

        let legendX = padding.left + 220;
        // PV Legend
        ctx.fillStyle = '#1d4ed8';
        ctx.fillRect(legendX, 17, 14, 10);
        ctx.fillStyle = '#334155';
        ctx.font = 'bold 11px "Segoe UI", sans-serif';
        ctx.fillText('Actual PV (°C)', legendX + 18, 22);

        // SV Legend
        legendX += 130;
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.setLineDash([5, 3]);
        ctx.moveTo(legendX, 22);
        ctx.lineTo(legendX + 16, 22);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#334155';
        ctx.fillText('Target SV (°C)', legendX + 22, 22);

        // MV Legend
        legendX += 130;
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(legendX, 22);
        ctx.lineTo(legendX + 16, 22);
        ctx.stroke();
        ctx.fillStyle = '#334155';
        ctx.fillText('Heating MV (%)', legendX + 22, 22);

        return canvas.toDataURL('image/png');
    };

    // Calculate statistical metrics
    const statsData = useMemo(() => {
        let maxPv = 0;
        let minPv = 9999;
        let sumPv = 0;
        let validPvCount = 0;

        logs.forEach((l) => {
            const pv = normalizeTemp(l.pv ?? l.actual ?? 0, l.decimal_point);
            if (pv !== null && pv > 0) {
                if (pv > maxPv) maxPv = pv;
                if (pv < minPv) minPv = pv;
                sumPv += pv;
                validPvCount++;
            }
        });

        if (minPv === 9999) minPv = 0;
        const avgPv = validPvCount > 0 ? sumPv / validPvCount : 0;
        return { maxPv, minPv, avgPv };
    }, [logs]);

    // F0 sistem otomatis sesuai docs/F0_CALCULATION_FORMULA.md (Trapezoidal Rule berbasis timestamp)
    const systemF0 = useMemo(() => calculateF0FromLogs(logs), [logs]);

    const isVerified = batch.verification_status === 'verified';

    // Derived untuk export PDF/Excel (info verifikasi hanya bila sudah verified)
    const groupName = groups.find((g) => g.id === batch.group_id)?.name ?? (batch.group_id ? `#${batch.group_id}` : '-');
    const exportF0Result = compareF0(systemF0, batch.target_f0 ?? null) ?? '-';
    const verifiedByTxt = batch.verified_by ?? '-';
    const verifiedAtTxt = batch.verified_at ? new Date(batch.verified_at).toLocaleString('id-ID') : '-';

    const [isExportingPdf, setIsExportingPdf] = useState(false);
    const [isPrintingNative, setIsPrintingNative] = useState(false);

    // Helper: generate full HTML string for report
    const generateReportHtml = (isForPreview: boolean = false) => {
        const chartDataUrl = generateThermalChartDataUrl();

        const rows = logs.map((l, idx) => {
            const pv = normalizeTemp(l.pv ?? l.actual ?? 0, l.decimal_point);
            const sv = normalizeTemp(l.sv ?? l.setting ?? 121.0, l.decimal_point);
            const mv = normalizeMvPercent(l);
            const pvNum = pv ?? 0;
            const svNum = sv ?? 121.0;
            const phase = l.phase_name || l.phase || (pvNum >= (svNum - 2) ? 'Sterilisasi (Holding)' : (pvNum > 40 ? 'Heating (Pemanasan)' : 'Idle / Cooling'));
            const timeStr = l.created_at ? new Date(l.created_at).toLocaleTimeString('id-ID') : `--:${idx}`;

            return {
                no: idx + 1,
                time: timeStr,
                pv: pv !== null ? pv.toFixed(1) : 'ERR',
                sv: sv !== null ? sv.toFixed(1) : '-',
                mv: `${mv.toFixed(1)}%`,
                phase,
            };
        });

        const previewBarHtml = isForPreview ? `
            <div class="no-print">
                <div>
                    <strong>Laporan Sterilisasi Batch #${batch.id}</strong> — Siap untuk dicetak atau disimpan sebagai PDF.
                </div>
                <div style="display: flex; gap: 8px;">
                    <button id="btnSavePdf" class="btn-print" style="background: #2563eb;" onclick="window.print()">Simpan / Cetak PDF</button>
                    <button onclick="window.close()" class="btn-close">Tutup</button>
                </div>
            </div>
        ` : '';

        const previewScriptHtml = '';

        return `
            <!DOCTYPE html>
            <html lang="id">
            <head>
                <meta charset="utf-8">
                <title>Laporan Batch #${batch.id} - ${machineTitle}</title>
                <style>
                    @page { size: A4 portrait; margin: 10mm 12mm 12mm 12mm; }
                    body {
                        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                        color: #1e293b;
                        background: #ffffff;
                        margin: 0;
                        padding: 16px;
                        font-size: 11px;
                        -webkit-print-color-adjust: exact;
                        print-color-adjust: exact;
                    }
                    .no-print {
                        background: #f8fafc;
                        border: 1px solid #cbd5e1;
                        padding: 12px 16px;
                        margin-bottom: 20px;
                        border-radius: 10px;
                        display: flex;
                        justify-content: space-between;
                        align-items: center;
                    }
                    .btn-print {
                        background: #1e3a5f;
                        color: #ffffff;
                        border: none;
                        padding: 8px 18px;
                        font-weight: bold;
                        border-radius: 6px;
                        cursor: pointer;
                        font-size: 12px;
                        transition: opacity 0.2s;
                    }
                    .btn-print:hover { opacity: 0.9; }
                    .btn-close {
                        background: #ffffff;
                        color: #475569;
                        border: 1px solid #cbd5e1;
                        padding: 8px 14px;
                        font-weight: bold;
                        border-radius: 6px;
                        cursor: pointer;
                        font-size: 12px;
                    }
                    .header {
                        border-bottom: 2px solid #1e3a5f;
                        padding-bottom: 8px;
                        margin-bottom: 14px;
                    }
                    .header h1 {
                        margin: 0 0 4px 0;
                        color: #1e3a5f;
                        font-size: 20px;
                        font-weight: 800;
                    }
                    .meta-bar {
                        display: flex;
                        justify-content: space-between;
                        font-size: 12px;
                        color: #475569;
                        font-weight: 600;
                    }
                    /* Summary KPI Table */
                    .summary-table {
                        width: 100%;
                        border-collapse: collapse;
                        margin-bottom: 16px;
                        font-size: 11px;
                    }
                    .summary-table td {
                        border: 1px solid #cbd5e1;
                        padding: 6px 10px;
                    }
                    .summary-table .lbl {
                        background: #f1f5f9;
                        color: #1e3a5f;
                        font-weight: bold;
                        width: 22%;
                    }
                    .summary-table .val {
                        color: #0f172a;
                    }
                    .summary-table .num {
                        text-align: right;
                        font-family: monospace;
                        font-weight: bold;
                    }
                    .badge {
                        display: inline-block;
                        padding: 2px 8px;
                        border-radius: 4px;
                        font-weight: bold;
                        font-size: 10px;
                    }
                    .badge-success { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
                    .badge-warning { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
                    
                    /* Chart Section */
                    .chart-box {
                        border: 1px solid #cbd5e1;
                        border-radius: 8px;
                        padding: 10px;
                        margin-bottom: 18px;
                        background: #ffffff;
                        page-break-inside: avoid;
                    }
                    .chart-box h3 {
                        margin: 0 0 8px 0;
                        color: #1e3a5f;
                        font-size: 13px;
                        font-weight: bold;
                    }
                    .chart-box img {
                        width: 100%;
                        height: auto;
                        display: block;
                        border-radius: 4px;
                    }

                    /* Log Table */
                    .table-title {
                        color: #1e3a5f;
                        font-size: 13px;
                        font-weight: bold;
                        margin: 0 0 8px 0;
                    }
                    table.data-table {
                        width: 100%;
                        border-collapse: collapse;
                        font-size: 11px;
                    }
                    table.data-table th, table.data-table td {
                        border: 1px solid #cbd5e1;
                        padding: 5px 8px;
                    }
                    table.data-table thead th {
                        background: #1e3a5f;
                        color: #ffffff;
                        font-weight: bold;
                        text-align: left;
                    }
                    table.data-table tr:nth-child(even) {
                        background: #f8fafc;
                    }
                    table.data-table .num {
                        text-align: right;
                        font-family: monospace;
                    }
                    .pv-cell { font-weight: bold; color: #1d4ed8; }
                    .sv-cell { font-weight: bold; color: #b45309; }
                    .mv-cell { font-weight: bold; color: #ea580c; }
                    
                    @media print {
                        .no-print { display: none !important; }
                        body { padding: 0; }
                    }
                </style>
            </head>
            <body>
                ${previewBarHtml}

                <div class="header">
                    <h1>Laporan Proses Sterilisasi Batch #${batch.id}</h1>
                    <div class="meta-bar">
                        <span><strong>Mesin / Controller:</strong> ${machineTitle}</span>
                        <span><strong>Waktu Cetak:</strong> ${new Date().toLocaleString('id-ID')}</span>
                    </div>
                </div>

                <!-- Summary KPI Table -->
                <table class="summary-table">
                    <tr>
                        <td class="lbl">Waktu Mulai</td>
                        <td class="val">${startTime.toLocaleString('id-ID')}</td>
                        <td class="lbl">Target Suhu (SV)</td>
                        <td class="num val-sv">${targetSv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Waktu Selesai</td>
                        <td class="val">${endTime ? endTime.toLocaleString('id-ID') : 'Sedang Berjalan'}</td>
                        <td class="lbl">Suhu Maksimum (Max PV)</td>
                        <td class="num">${statsData.maxPv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Total Durasi</td>
                        <td class="val"><b>${durationMinutes !== null ? `${durationMinutes} Menit` : '--'}</b></td>
                        <td class="lbl">Suhu Rata-rata (PV)</td>
                        <td class="num">${statsData.avgPv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Status Batch</td>
                        <td class="val">
                            <span class="badge ${batch.end_time ? 'badge-success' : 'badge-warning'}">
                                ${batch.end_time ? 'SELESAI' : 'SEDANG BERJALAN'}
                            </span>
                        </td>
                        <td class="lbl">Total Data Points</td>
                        <td class="num">${logs.length.toLocaleString('id-ID')} Titik</td>
                    </tr>
                    ${isVerified ? `
                    <tr>
                        <td class="lbl">Status Verifikasi</td>
                        <td class="val">
                            <span class="badge badge-success">VERIFIED</span>
                        </td>
                        <td class="lbl">Product</td>
                        <td class="val">${batch.product ?? '-'}</td>
                    </tr>
                    <tr>
                        <td class="lbl">Batch</td>
                        <td class="val">${batch.batch_code ?? '-'}</td>
                        <td class="lbl">Group</td>
                        <td class="val">${groupName}</td>
                    </tr>
                    <tr>
                        <td class="lbl">F0 Sistem</td>
                        <td class="num">${systemF0.toFixed(2)} min</td>
                        <td class="lbl">Hasil F0</td>
                        <td class="num">${exportF0Result}</td>
                    </tr>
                    <tr>
                        <td class="lbl">Diverifikasi Oleh</td>
                        <td class="val">${verifiedByTxt}</td>
                        <td class="lbl">Diverifikasi Tanggal</td>
                        <td class="val">${verifiedAtTxt}</td>
                    </tr>
                    ` : `
                    <tr>
                        <td class="lbl">F0 Sistem</td>
                        <td class="num" colspan="3">${systemF0.toFixed(2)} min</td>
                    </tr>
                    `}
                </table>

                <!-- Embedded Chart Curve -->
                <div class="chart-box">
                    <h3>Grafik Profil Termal Sterilisasi Retort (PV vs SV vs MV)</h3>
                    <img id="chartImg" src="${chartDataUrl}" alt="Grafik Profil Termal" />
                </div>

                <!-- Detailed Data Log Table -->
                <h3 class="table-title">Rincian Riwayat Data Log Sterilisasi</h3>
                <table class="data-table">
                    <thead>
                        <tr>
                            <th style="width: 40px; text-align: center;">No</th>
                            <th>Waktu</th>
                            <th class="num">Actual PV (°C)</th>
                            <th class="num">Setting SV (°C)</th>
                            <th class="num">Heating MV (%)</th>
                            <th>Fase / Keterangan</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rows
                            .map(
                                (r) => `
                            <tr>
                                <td style="text-align: center; color: #64748b;">${r.no}</td>
                                <td>${r.time}</td>
                                <td class="num pv-cell">${r.pv}</td>
                                <td class="num sv-cell">${r.sv}</td>
                                <td class="num mv-cell">${r.mv}</td>
                                <td>${r.phase}</td>
                            </tr>
                        `
                            )
                            .join('')}
                    </tbody>
                </table>

                ${previewScriptHtml}
            </body>
            </html>
        `;
    };

    // Export Handlers
    const handleDownloadPDF = async () => {
        if (isExportingPdf) return;
        setIsExportingPdf(true);
        try {
            const reportHtml = generateReportHtml(false);
            const response = await axios.post(`/historian/${batch.id}/export-pdf`, {
                html: reportHtml,
            }, {
                responseType: 'blob',
                timeout: 60000,
            });

            const blob = new Blob([response.data], { type: 'application/pdf' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `Laporan_Batch_${batch.id}_${machineTitle.replace(/\s+/g, '_')}.pdf`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
        } catch (err: any) {
            console.error('Download PDF error:', err);
            alert('Gagal mendownload PDF secara otomatis: ' + (err.response?.data?.message || err.message || 'Layanan tidak merespons'));
        } finally {
            setIsExportingPdf(false);
        }
    };

    const handlePrintReport = async () => {
        if (isPrintingNative) return;
        setIsPrintingNative(true);
        try {
            const reportHtml = generateReportHtml(false);
            const res = await axios.post(`/historian/${batch.id}/print-native`, {
                html: reportHtml,
            }, {
                timeout: 30000,
            });
            if (res.data?.success) {
                return;
            }
            handleOpenPreview();
        } catch (err) {
            console.warn('Native print error, falling back to preview window', err);
            handleOpenPreview();
        } finally {
            setIsPrintingNative(false);
        }
    };

    const handleOpenPreview = () => {
        const printWindow = window.open('', '_blank');
        if (!printWindow) return;
        const reportHtml = generateReportHtml(true);
        printWindow.document.write(reportHtml);
        printWindow.document.close();
    };

    useEffect(() => {
        (window as any).saveReportPdf = handleDownloadPDF;
        (window as any).printReportNative = handlePrintReport;
        return () => {
            delete (window as any).saveReportPdf;
            delete (window as any).printReportNative;
        };
    }, [batch.id, logs, machineTitle]);

    // Excel (.xls) Export matching surface-mine-production
    const handleDownloadExcel = () => {
        if (!logs.length) return;

        const chartDataUrl = generateThermalChartDataUrl();

        const rows = logs.map((l, idx) => {
            const pv = normalizeTemp(l.pv ?? l.actual ?? 0, l.decimal_point);
            const sv = normalizeTemp(l.sv ?? l.setting ?? 121.0, l.decimal_point);
            const mv = normalizeMvPercent(l);
            const pvNum = pv ?? 0;
            const svNum = sv ?? 121.0;
            const phase = l.phase_name || l.phase || (pvNum >= (svNum - 2) ? 'Sterilisasi (Holding)' : (pvNum > 40 ? 'Heating' : 'Cooling'));
            const timeStr = l.created_at ? new Date(l.created_at).toLocaleTimeString('id-ID') : `--:${idx}`;

            return `<tr>
                <td style="padding: 5px; border: 1px solid #cbd5e1; text-align: center; mso-number-format:'0';">${idx + 1}</td>
                <td style="padding: 5px; border: 1px solid #cbd5e1; text-align: center; mso-number-format:'\\@';">${timeStr}</td>
                <td style="padding: 5px; border: 1px solid #cbd5e1; text-align: right; color: #1d4ed8; font-weight: bold; mso-number-format:'0\\.0';">${pv !== null ? pv.toFixed(1) : 'ERR'}</td>
                <td style="padding: 5px; border: 1px solid #cbd5e1; text-align: right; color: #b45309; font-weight: bold; mso-number-format:'0\\.0';">${sv !== null ? sv.toFixed(1) : '-'}</td>
                <td style="padding: 5px; border: 1px solid #cbd5e1; text-align: right; color: #ea580c; mso-number-format:'0\\.0%';">${mv.toFixed(1)}%</td>
                <td style="padding: 5px; border: 1px solid #cbd5e1; mso-number-format:'\\@';">${phase}</td>
            </tr>`;
        }).join('');

        const excelTemplate = `
            <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
            <head>
                <meta charset="utf-8">
                <style>
                    body { font-family: "Segoe UI", Arial, sans-serif; font-size: 11px; }
                    table { border-collapse: collapse; width: 100%; margin-bottom: 16px; }
                    th, td { border: 1px solid #cbd5e1; padding: 6px 8px; }
                    .h { background: #1e3a5f; color: #ffffff; font-weight: bold; }
                    .lbl { background: #f1f5f9; color: #1e3a5f; font-weight: bold; }
                    .num { text-align: right; }
                </style>
            </head>
            <body>
                <h2 style="color: #1e3a5f; margin-bottom: 4px;">Laporan Proses Sterilisasi Batch #${batch.id}</h2>
                <p style="color: #475569; margin-top: 0;">Mesin / Controller: ${machineTitle} | Waktu Ekspor: ${new Date().toLocaleString('id-ID')}</p>

                <!-- KPI Summary Table -->
                <table border="1">
                    <tr>
                        <td class="lbl">Waktu Mulai</td><td>${startTime.toLocaleString('id-ID')}</td>
                        <td class="lbl">Target Suhu (SV)</td><td class="num" style="font-weight: bold; color: #b45309; mso-number-format:'0\\.0';">${targetSv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Waktu Selesai</td><td>${endTime ? endTime.toLocaleString('id-ID') : 'Sedang Berjalan'}</td>
                        <td class="lbl">Suhu Maksimum (Max PV)</td><td class="num" style="font-weight: bold; color: #dc2626; mso-number-format:'0\\.0';">${statsData.maxPv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Total Durasi</td><td>${durationMinutes !== null ? `${durationMinutes} Menit` : '--'}</td>
                        <td class="lbl">Suhu Rata-rata (PV)</td><td class="num" style="font-weight: bold; color: #1d4ed8; mso-number-format:'0\\.0';">${statsData.avgPv.toFixed(1)} °C</td>
                    </tr>
                    <tr>
                        <td class="lbl">Status Batch</td><td>${batch.end_time ? 'SELESAI' : 'SEDANG BERJALAN'}</td>
                        <td class="lbl">Total Data Points</td><td class="num" style="mso-number-format:'0';">${logs.length} Titik</td>
                    </tr>
                    ${isVerified ? `
                    <tr>
                        <td class="lbl">Status Verifikasi</td><td>VERIFIED</td>
                        <td class="lbl">Product</td><td>${batch.product ?? '-'}</td>
                    </tr>
                    <tr>
                        <td class="lbl">Batch</td><td>${batch.batch_code ?? '-'}</td>
                        <td class="lbl">Group</td><td>${groupName}</td>
                    </tr>
                    <tr>
                        <td class="lbl">F0 Sistem</td><td class="num" style="mso-number-format:'0\\.00';">${systemF0.toFixed(2)} min</td>
                        <td class="lbl">Hasil F0</td><td class="num">${exportF0Result}</td>
                    </tr>
                    <tr>
                        <td class="lbl">Diverifikasi Oleh</td><td>${verifiedByTxt}</td>
                        <td class="lbl">Diverifikasi Tanggal</td><td>${verifiedAtTxt}</td>
                    </tr>
                    ` : `
                    <tr>
                        <td class="lbl">F0 Sistem</td><td class="num" colspan="3" style="mso-number-format:'0\\.00';">${systemF0.toFixed(2)} min</td>
                    </tr>
                    `}
                </table>

                <!-- Embedded Thermal Chart Image in Excel -->
                <br/>
                <table border="1" style="width: 100%; border-collapse: collapse;">
                    <thead>
                        <tr class="h">
                            <th colspan="6" style="text-align: left; padding: 8px 12px; font-size: 13px;">
                                Grafik Profil Termal Sterilisasi Retort (PV vs SV vs MV)
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td colspan="6" style="text-align: center; padding: 15px; background: #ffffff;">
                                <img src="${chartDataUrl}" width="850" height="310" alt="Grafik Profil Termal Sterilisasi Retort" />
                            </td>
                        </tr>
                    </tbody>
                </table>

                <br/>
                <h3 style="color: #1e3a5f; margin-bottom: 6px;">Tabel Riwayat Data Log Sterilisasi (Per Detik)</h3>
                <table border="1">
                    <thead>
                        <tr class="h">
                            <th style="width: 40px;">No</th>
                            <th>Waktu</th>
                            <th class="num">Actual PV (°C)</th>
                            <th class="num">Setting SV (°C)</th>
                            <th class="num">Heating MV (%)</th>
                            <th>Fase / Keterangan</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rows}
                    </tbody>
                </table>
            </body>
            </html>
        `;

        const blob = new Blob([excelTemplate], { type: 'application/vnd.ms-excel;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `Laporan_Batch_${batch.id}_${machineTitle.replace(/\s+/g, '_')}.xls`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };


    return (
        <div className="space-y-6">
            {/* Top Toolbar */}
            <div className="flex items-center justify-between gap-4">
                {onBack ? (
                    <button
                        type="button"
                        onClick={onBack}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-black text-slate-700 hover:bg-slate-50 transition-all shadow-sm cursor-pointer"
                    >
                        <ChevronLeft size={16} />
                        <span>Kembali ke History</span>
                    </button>
                ) : (
                    <Link
                        href={route('historian.index')}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-black text-slate-700 hover:bg-slate-50 transition-all shadow-sm"
                    >
                        <ChevronLeft size={16} />
                        <span>Kembali ke History</span>
                    </Link>
                )}

                {/* Download Dropdown */}
                <div className="relative">
                    <button
                        type="button"
                        onClick={(e) => {
                            e.stopPropagation();
                            setShowDownloadMenu((prev) => !prev);
                        }}
                        className="inline-flex items-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-black px-4 py-2.5 shadow-md transition-all"
                    >
                        <Download size={14} />
                        <span>Download Laporan</span>
                        <ChevronDown size={14} className={`transition-transform duration-200 ${showDownloadMenu ? 'rotate-180' : ''}`} />
                    </button>

                    {showDownloadMenu && (
                        <div
                            className="absolute right-0 mt-2 w-52 rounded-2xl bg-white p-1.5 shadow-2xl border border-slate-200 z-50 animate-in fade-in"
                            onClick={(e) => e.stopPropagation()}
                        >
                            <button
                                type="button"
                                disabled={isExportingPdf}
                                onClick={() => {
                                    handleDownloadPDF();
                                    setShowDownloadMenu(false);
                                }}
                                className="w-full flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left disabled:opacity-50"
                            >
                                {isExportingPdf ? (
                                    <Loader2 size={15} className="animate-spin text-blue-600" />
                                ) : (
                                    <FileText size={15} className="text-blue-600" />
                                )}
                                <div>
                                    <div className="font-extrabold text-slate-900">
                                        {isExportingPdf ? 'Membuat PDF...' : 'Download PDF (.pdf)'}
                                    </div>
                                    <div className="text-[10px] text-slate-500 font-medium">Simpan dokumen langsung ke komputer</div>
                                </div>
                            </button>
                            <button
                                type="button"
                                disabled={isPrintingNative}
                                onClick={() => {
                                    handlePrintReport();
                                    setShowDownloadMenu(false);
                                }}
                                className="w-full flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left disabled:opacity-50"
                            >
                                {isPrintingNative ? (
                                    <Loader2 size={15} className="animate-spin text-indigo-600" />
                                ) : (
                                    <Printer size={15} className="text-indigo-600" />
                                )}
                                <div>
                                    <div className="font-extrabold text-slate-900">Cetak ke Printer</div>
                                    <div className="text-[10px] text-slate-500 font-medium">Buka dialog printer Windows</div>
                                </div>
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    handleDownloadExcel();
                                    setShowDownloadMenu(false);
                                }}
                                className="w-full flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left"
                            >
                                <FileSpreadsheet size={15} className="text-emerald-600" />
                                <div>
                                    <div className="font-extrabold text-slate-900">Download Excel (.xls)</div>
                                    <div className="text-[10px] text-slate-500 font-medium">Tabel Berformat & Ringkasan KPI</div>
                                </div>
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    handleOpenPreview();
                                    setShowDownloadMenu(false);
                                }}
                                className="w-full flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors text-left border-t border-slate-100 mt-1 pt-2"
                            >
                                <Eye size={15} className="text-amber-600" />
                                <div>
                                    <div className="font-extrabold text-slate-900">Pratinjau Dokumen</div>
                                    <div className="text-[10px] text-slate-500 font-medium">Lihat tampilan laporan di jendela terpisah</div>
                                </div>
                            </button>

                        </div>
                    )}
                </div>
            </div>

            {/* Batch Info Header Card */}
            <div className="rounded-3xl border border-slate-200/90 bg-white/95 p-6 shadow-lg backdrop-blur-xl">
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <div className="flex flex-wrap items-center gap-2.5">
                            {isEsp ? (
                                <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 text-emerald-900 border border-emerald-300 px-2.5 py-1 text-xs font-black shadow-sm">
                                    ESP32 Logger (WiFi/MQTT)
                                </span>
                            ) : (
                                <span className="inline-flex items-center gap-1 rounded-lg bg-blue-100 text-blue-900 border border-blue-300 px-2.5 py-1 text-xs font-black shadow-sm">
                                    Autonics TN (RS-485)
                                </span>
                            )}
                            <h2 className="text-2xl font-black tracking-tight text-slate-900">
                                Proses #{batch.id} ({machineTitle})
                            </h2>
                            {isVerified ? (
                                <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-bold text-emerald-700">
                                    <CheckCircle2 size={12} /> VERIFIED
                                </span>
                            ) : (
                                <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-xs font-bold text-slate-700">
                                    {batch.end_time ? 'SELESAI' : 'SEDANG BERJALAN'}
                                </span>
                            )}
                        </div>
                        <p className="text-xs font-semibold text-slate-500 mt-1">
                            {timeRangeStr} • {durationMinutes !== null ? `${durationMinutes} Menit` : '--'} • {logs.length} Data Points
                        </p>
                        <p className="text-xs font-bold text-slate-700 mt-1.5">
                            F0 sistem (otomatis): {systemF0.toFixed(2)} min
                            {isVerified && (
                                <span
                                    className={`ml-2 inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-black ${
                                        batch.sterility_criterion === 'PASS'
                                            ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                            : 'bg-rose-50 border-rose-200 text-rose-700'
                                    }`}
                                >
                                    {batch.sterility_criterion} • F0 {Number(batch.target_f0 ?? batch.min_f0_achieved ?? systemF0).toFixed(2)} min
                                </span>
                            )}
                        </p>
                    </div>
                </div>
            </div>

            {/* Ringkasan Verifikasi (Read-only, hanya tampil jika batch sudah diverifikasi) */}
            {isVerified && (
                <section className="rounded-3xl border border-emerald-200/80 bg-emerald-50/40 p-6 sm:p-7 shadow-lg backdrop-blur-xl">
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-emerald-100 pb-3">
                        <h2 className="font-extrabold text-slate-900 text-lg tracking-tight">Verifikasi Batch</h2>
                        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-bold text-emerald-700">
                            <CheckCircle2 size={12} /> VERIFIED
                        </span>
                    </div>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5 text-xs">
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Product</dt><dd className="font-extrabold text-slate-900 text-right">{batch.product ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Batch</dt><dd className="font-extrabold text-slate-900 text-right">{batch.batch_code ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Scheduled Process</dt><dd className="font-extrabold text-slate-900 text-right">{batch.scheduled_process ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Minimum F0</dt><dd className="font-extrabold text-slate-900 text-right">{batch.min_f0_achieved ?? '-'} min</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Target F0</dt><dd className="font-extrabold text-slate-900 text-right">{batch.target_f0 ?? '-'} min</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Process deviation</dt><dd className="font-extrabold text-slate-900 text-right">{batch.process_deviation ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Sterility criterion</dt><dd className="font-extrabold text-slate-900 text-right">{batch.sterility_criterion ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Group</dt><dd className="font-extrabold text-slate-900 text-right">{groups.find((g) => g.id === batch.group_id)?.name ?? (batch.group_id ? `#${batch.group_id}` : '-')}</dd></div>
                        <div className="flex justify-between gap-4 border-b border-emerald-100/70 pb-1.5"><dt className="font-bold text-slate-500">Verified by</dt><dd className="font-extrabold text-slate-900 text-right">{batch.verified_by ?? '-'}</dd></div>
                        <div className="flex justify-between gap-4 pb-1.5"><dt className="font-bold text-slate-500">Verified at</dt><dd className="font-extrabold text-slate-900 text-right">{batch.verified_at ? new Date(batch.verified_at).toLocaleString('id-ID') : '-'}</dd></div>
                    </dl>
                </section>
            )}

            {/* Thermal Sterilization Profile Chart (Clean Retort Thermal Chart) */}
            <section className="rounded-3xl border border-slate-200/90 bg-white/95 p-6 sm:p-7 shadow-lg backdrop-blur-xl">
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
                    <div>
                        <div className="flex items-center gap-2.5">
                            <h2 className="font-extrabold text-slate-900 text-xl tracking-tight">
                                Profil Termal Sterilisasi Retort
                            </h2>
                            <span className="bg-blue-100 text-blue-900 text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full border border-blue-200">
                                Thermal Profile
                            </span>
                        </div>
                        <p className="text-xs text-slate-500 mt-1 font-medium">
                            Kurva pemanasan riil dengan pembagian zona langkah (CUT, Holding Time & F₀, Cooling Time) berbasis waktu proses.
                        </p>
                    </div>
                    <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-black border ${
                            batch.end_time
                                ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                                : 'bg-amber-100 text-amber-900 border-amber-300'
                        }`}
                    >
                        <span
                            className={`h-2.5 w-2.5 rounded-full ${
                                batch.end_time ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                            }`}
                        ></span>
                        {batch.end_time ? 'SELESAI' : 'LIVE MONITOR'}
                    </span>
                </div>

                <RetortThermalChart
                    data={logs}
                    targetSv={targetSv}
                    height={380}
                    isRunning={Boolean(batch.end_time === null)}
                    showZones={true}
                />
            </section>

            {/* Process Logs (Active Heating) Table */}
            <section className="rounded-3xl border border-slate-200/90 bg-white/95 p-7 shadow-lg backdrop-blur-xl">
                <div className="mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <h2 className="font-extrabold text-slate-900 text-xl">Process Logs (Active Heating)</h2>
                        <p className="text-xs text-slate-500 mt-0.5">
                            {totalRows > 0
                                ? `Menampilkan ${(tablePage - 1) * pageSize + 1}–${Math.min(
                                      tablePage * pageSize,
                                      totalRows
                                  )} dari ${totalRows} data points tersimpan.`
                                : 'Belum ada reading yang tersimpan.'}
                        </p>
                    </div>

                    <div className="flex items-center gap-3">
                        <div className="flex items-center gap-2">
                            <label htmlFor="detail-per-page" className="text-xs font-bold text-slate-500 whitespace-nowrap">
                                Per halaman
                            </label>
                            <select
                                id="detail-per-page"
                                value={pageSize}
                                onChange={(e) => {
                                    setPageSize(Number(e.target.value));
                                    setTablePage(1);
                                }}
                                className="rounded-xl border-slate-300 bg-white text-xs font-bold text-slate-800 shadow-sm focus:border-amber-500 focus:ring-amber-500 py-1.5 px-5"
                            >
                                <option value={25}>25</option>
                                <option value={50}>50</option>
                                <option value={100}>100</option>
                            </select>
                        </div>
                        <span className="rounded-full bg-blue-50 border border-blue-200 px-3.5 py-1 text-xs font-extrabold text-blue-700">
                            {totalRows} records
                        </span>
                    </div>
                </div>

                <div className="max-h-[460px] overflow-auto rounded-2xl border border-slate-200">
                    <table className="min-w-full divide-y divide-slate-200 text-sm">
                        <thead className="sticky top-0 bg-[#0f172a] text-left text-xs font-black uppercase tracking-wider text-white">
                            <tr>
                                <th className="px-5 py-3.5">TIME</th>
                                <th className="px-5 py-3.5">PV (°C)</th>
                                <th className="px-5 py-3.5">SV (°C)</th>
                                <th className="px-5 py-3.5">HEAT MV</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white font-mono">
                            {paginatedLogs.length === 0 ? (
                                <tr>
                                    <td colSpan={4} className="px-5 py-10 text-center font-sans font-bold text-slate-400">
                                        Belum ada reading dengan heating aktif pada batch ini.
                                    </td>
                                </tr>
                            ) : (
                                paginatedLogs.map((log, index) => {
                                    const pv = normalizeTemp(log.pv ?? log.actual ?? 0, log.decimal_point);
                                    const sv = normalizeTemp(log.sv ?? log.setting ?? 121.0, log.decimal_point);
                                    const mv = normalizeMvPercent(log);

                                    return (
                                        <tr key={`${log.created_at ?? index}-${index}`} className="hover:bg-blue-50/70 transition-colors">
                                            <td className="whitespace-nowrap px-5 py-3 text-slate-600 font-bold">
                                                {log.created_at ? new Date(log.created_at).toLocaleTimeString('id-ID') : '--'}
                                            </td>
                                            <td className="px-5 py-3 font-extrabold text-blue-700">
                                                {pv !== null ? pv.toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : 'ERR'}
                                            </td>
                                            <td className="px-5 py-3 font-extrabold text-amber-700">
                                                {sv !== null ? sv.toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '-'}
                                            </td>
                                            <td className="px-5 py-3 font-extrabold text-amber-600">
                                                {mv.toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>

                {totalRows > pageSize && (
                    <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-2 pt-4">
                        <button
                            type="button"
                            onClick={() => setTablePage((p) => Math.max(1, p - 1))}
                            disabled={tablePage <= 1}
                            className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-black text-slate-700 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition-all"
                        >
                            Sebelumnya
                        </button>
                        <span className="text-xs font-bold text-slate-600">
                            Halaman {tablePage} dari {totalPages}
                        </span>
                        <button
                            type="button"
                            onClick={() => setTablePage((p) => Math.min(totalPages, p + 1))}
                            disabled={tablePage >= totalPages}
                            className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-black text-slate-700 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition-all"
                        >
                            Berikutnya
                        </button>
                    </div>
                )}
            </section>
        </div>
    );
}
