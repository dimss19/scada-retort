import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { Head, Link, router, usePage } from '@inertiajs/react';
import { useEffect, useState } from 'react';
import axios from 'axios';
import {
    getSharedBrowserConnection,
    subscribeSharedBrowserConnection,
    modbusReadInputRegisters,
    modbusReadHoldingRegisters,
    modbusWriteSingleRegister,
    modbusWriteMultipleRegisters,
    verifyPatternWrite,
    formatMmSs,
} from '@/Components/Tn/webSerialModbus';

export default function Index({ recipes = [], controllers = [] }: { recipes?: any[], controllers?: any[] }) {
    const activeTnId = (usePage().props as any).ui?.active_tn_id;
    const [selectedController, setSelectedController] = useState(activeTnId || (controllers.length > 0 ? controllers[0].id : ''));
    const [isScanning, setIsScanning] = useState(false);
    const [scanMessage, setScanMessage] = useState({ text: '', type: '' });

    const [applyingId, setApplyingId] = useState<number | null>(null);
    const [usbConnected, setUsbConnected] = useState<boolean>(() => !!getSharedBrowserConnection());
    const [dupPrompt, setDupPrompt] = useState<{
        pattern: number;
        existing: { id: number; name: string; step_count: number; updated_at: string };
        newSteps: number;
        resolve: (choice: 'overwrite' | 'create' | 'skip') => void;
    } | null>(null);

    useEffect(
        () => subscribeSharedBrowserConnection(() => setUsbConnected(!!getSharedBrowserConnection())),
        [],
    );

    const resolveTarget = () => {
        const id = selectedController || activeTnId || (controllers.length > 0 ? controllers[0].id : '');
        const ctrl = controllers.find((c: any) => String(c.id) === String(id));
        const shared = getSharedBrowserConnection();
        return {
            id,
            slave: (shared?.slave ?? (ctrl as any)?.slave_id ?? 2) as number,
            shared,
        };
    };

    const handleApplyPattern = async (recipeId: number, recipeName: string) => {
        const target = resolveTarget();
        const targetController = target.id;

        // Jalur USB browser: ambil payload dulu agar preview nilai (TM0 dst)
        // bisa ditampilkan di konfirmasi — user bisa cocokkan dengan ekspektasi.
        if (target.shared) {
            setApplyingId(recipeId);
            try {
                setScanMessage({ text: `Menulis '${recipeName}' via USB browser... ambil payload.`, type: 'info' });
                const pay = (await axios.get(route('tn.recipes.device-payload', recipeId), {
                    params: targetController ? { tn_id: targetController } : {},
                })).data;
                const stepCount: number = pay.config?.[8] ?? 0;
                const dpScale = Math.pow(10, Math.max(0, Math.min(3, Number(pay.decimal_point ?? 1))));
                const preview = Array.from({ length: Math.min(3, stepCount) }, (_, i) => {
                    const sv = (pay.steps?.[i * 2] ?? 0) / dpScale;
                    const tm = formatMmSs(pay.steps?.[i * 2 + 1] ?? 0);
                    return `Step${i}: SV=${sv}, TM${i}=${tm}`;
                }).join('\n');
                if (!confirm(`Tulis '${recipeName}' (PTN.${pay.pattern_number}, ${stepCount} step) ke controller?\n${preview}${stepCount > 3 ? `\n... (+${stepCount - 3} step)` : ''}`)) {
                    setScanMessage({ text: 'Penulisan dibatalkan.', type: 'error' });
                    return;
                }
                // Controller harus STOP agar tulis pattern diterima hardware.
                const runState = await modbusReadHoldingRegisters(target.shared.port, target.slave, 0, 1);
                if (runState[0] === 0) {
                    if (!confirm('Controller sedang RUNNING. Tulis pattern saat RUN bisa ditolak hardware. Lanjutkan?')) {
                        setScanMessage({ text: 'Penulisan dibatalkan (controller RUNNING).', type: 'error' });
                        return;
                    }
                }
                const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
                setScanMessage({ text: `Menulis PTN.${pay.pattern_number} via USB (pilih pattern)...`, type: 'info' });
                await modbusWriteSingleRegister(target.shared.port, target.slave, 204, pay.pattern_number);
                await wait(400); // beri waktu controller commit pilihan pattern
                setScanMessage({ text: `Menulis konfigurasi pattern (200-208)...`, type: 'info' });
                await modbusWriteMultipleRegisters(target.shared.port, target.slave, 200, pay.config);
                await wait(400); // beri waktu controller commit config
                setScanMessage({ text: `Menulis 20 step (209-248)...`, type: 'info' });
                await modbusWriteMultipleRegisters(target.shared.port, target.slave, 209, pay.steps);
                await wait(400);
                // Verifikasi baca-balik: ACK saja tidak cukup, pastikan nilai nempel.
                setScanMessage({ text: `Verifikasi baca-balik...`, type: 'info' });
                const check = await verifyPatternWrite(target.shared.port, target.slave, pay);
                if (!check.ok) {
                    const first = check.mismatches.slice(0, 5)
                        .map((m) => `${m.label}: ditulis ${m.wrote}, terbaca ${m.read}`)
                        .join('; ');
                    const more = check.mismatches.length > 5 ? ` (+${check.mismatches.length - 5} lagi)` : '';
                    setScanMessage({
                        text: `Tulis selesai tapi ${check.mismatches.length} nilai TIDAK cocok: ${first}${more}. Kemungkinan controller menolak (masih RUN?) atau timing kurang.`,
                        type: 'error',
                    });
                    return;
                }
                const done = await axios.post(
                    route('tn.recipes.apply', { recipe: recipeId, tn: targetController || undefined }),
                    {},
                    { params: { browser_written: 1 } },
                );
                setScanMessage({ text: `${done.data.message || 'Pattern berhasil ditulis via USB browser!'} (terverifikasi baca-balik cocok).`, type: 'success' });
            } catch (error: any) {
                const msg = error.response?.data?.error || error.message || 'Gagal menulis pattern via USB browser.';
                setScanMessage({ text: msg, type: 'error' });
            } finally {
                setApplyingId(null);
            }
            return;
        }

        setScanMessage({ text: `Menulis parameter '${recipeName}' ke TN Autonics via Modbus...`, type: 'info' });

        if (!confirm(`Kirim dan terapkan '${recipeName}' langsung ke memori TN Autonics?`)) {
            return;
        }
        setApplyingId(recipeId);

        try {
            const response = await axios.post(route('tn.recipes.apply', { recipe: recipeId, tn: targetController || undefined }));
            setScanMessage({ text: response.data.message || 'Pattern berhasil ditulis ke TN Autonics!', type: 'success' });
        } catch (error: any) {
            const msg = error.response?.data?.error || 'Gagal menulis pattern ke TN Autonics.';
            setScanMessage({ text: msg, type: 'error' });
        } finally {
            setApplyingId(null);
        }
    };

    const handleAutoScan = async () => {
        const target = resolveTarget();
        const targetController = target.id;
        if (!targetController) {
            setScanMessage({ text: 'Tidak ada controller yang tersedia.', type: 'error' });
            return;
        }

        if (!confirm('PERINGATAN: Memindai semua pattern mengharuskan controller dalam mode STOP. Apakah Anda ingin melanjutkan?')) {
            return;
        }

        // Jalur USB browser: baca semua pattern langsung dari Chrome.
        if (target.shared) {
            setIsScanning(true);
            let originalPattern = 0;
            let currentActivePattern = 0;
            let originalMode: number | null = null;
            let switchedModeToProg = false;
            try {
                const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
                const runState = await modbusReadHoldingRegisters(target.shared.port, target.slave, 0, 1);
                if (runState[0] === 0) {
                    setScanMessage({ text: 'Controller sedang RUNNING. Stop dulu sebelum scan pattern.', type: 'error' });
                    return;
                }

                // Cek Communication Write (400607 / addr 606: 0=EN.A, 1=DIS.A) dan Mode (400007 / addr 6: 0=FIX, 1=PROG)
                let commWriteDisabled = false;
                try {
                    const cw = await modbusReadHoldingRegisters(target.shared.port, target.slave, 606, 1);
                    commWriteDisabled = (cw[0] ?? 0) === 1;
                } catch {
                    // abaikan bila gagal baca
                }
                try {
                    const modeRegs = await modbusReadHoldingRegisters(target.shared.port, target.slave, 6, 1);
                    originalMode = modeRegs[0] ?? 1;
                } catch {
                    originalMode = null;
                }

                const cur = await modbusReadHoldingRegisters(target.shared.port, target.slave, 204, 1);
                originalPattern = cur[0] ?? 0;
                currentActivePattern = originalPattern;

                let scannedDp = 1;
                try {
                    const dpRegs = await modbusReadInputRegisters(target.shared.port, target.slave, 1001, 1);
                    if (dpRegs.length > 0) scannedDp = dpRegs[0];
                } catch {
                    // fallback dp=1
                }

                let saved = 0;
                let overwritten = 0;
                let skipped = 0;
                const postScanSave = async (p: number, config: number[], steps: number[], onDup?: string) => {
                    const res = await axios.post(route('tn.recipes.scan-save'), {
                        tn_id: targetController,
                        pattern_number: p,
                        config,
                        steps,
                        decimal_point: scannedDp,
                        ...(onDup ? { on_duplicate: onDup } : {}),
                    });
                    return res.data;
                };

                const saveScannedPattern = async (p: number, config: number[], steps: number[]) => {
                    if ((config[8] ?? 0) <= 0) return;
                    const data = await postScanSave(p, config, steps);
                    if (data.duplicate && data.existing) {
                        const choice = await new Promise<'overwrite' | 'create' | 'skip'>((resolve) => {
                            setDupPrompt({
                                pattern: p,
                                existing: data.existing,
                                newSteps: config[8] ?? 0,
                                resolve,
                            });
                        });
                        setDupPrompt(null);
                        if (choice !== 'skip') {
                            const data2 = await postScanSave(p, config, steps, choice);
                            if (data2.updated) overwritten++;
                            else saved++;
                        } else {
                            await postScanSave(p, config, steps, 'skip');
                            skipped++;
                        }
                    } else if (data.updated) {
                        overwritten++;
                    } else {
                        saved++;
                    }
                };

                // Jika Communication Write = DIS.A, semua FC06 ditolak dengan Exception 0x04 (14_Communication.md).
                // Tetap baca pattern aktif sekarang secara read-only lalu beri petunjuk jelas.
                if (commWriteDisabled) {
                    setScanMessage({ text: `Communication Write = DIS.A, membaca Pattern aktif (PTN.${originalPattern}) saja...`, type: 'info' });
                    const config = await modbusReadHoldingRegisters(target.shared.port, target.slave, 200, 9);
                    const steps = await modbusReadHoldingRegisters(target.shared.port, target.slave, 209, 40);
                    await saveScannedPattern(originalPattern, config, steps);
                    setScanMessage({
                        text: `Hanya PTN.${originalPattern} yang terbaca karena Communication Write di TN Autonics = DIS.A (menolak pindah pattern). Ubah COMM → Co.Wr menjadi EN.A di panel TN Autonics untuk scan semua Pattern 0–9.`,
                        type: 'error',
                    });
                    if (saved > 0 || overwritten > 0) router.reload();
                    return;
                }

                // Jika controller sedang di mode FIX (400007=0), pindah sementara ke PROG (1) agar tulis PTN (204) diizinkan.
                if (originalMode === 0) {
                    setScanMessage({ text: 'Controller di mode FIX — berpindah sementara ke mode PROG untuk scan pattern...', type: 'info' });
                    try {
                        await modbusWriteSingleRegister(target.shared.port, target.slave, 6, 1);
                        switchedModeToProg = true;
                        await wait(250);
                    } catch {
                        // Lanjutkan — jika memang terkunci akan tertangkap di pesan error diagnostik di bawah
                    }
                }

                // Scan mulai dari pattern yang sedang aktif dulu (tanpa perlu tulis register 204), baru sisanya 0..9
                const scanOrder = [originalPattern, ...Array.from({ length: 10 }, (_, i) => i).filter((i) => i !== originalPattern)];
                const writeBlockedPatterns: number[] = [];

                for (const p of scanOrder) {
                    setScanMessage({ text: `Scan via USB: membaca pattern ${p}/9...`, type: 'info' });
                    if (p !== currentActivePattern) {
                        try {
                            await modbusWriteSingleRegister(target.shared.port, target.slave, 204, p);
                            currentActivePattern = p;
                            await wait(200);
                        } catch (writeErr: any) {
                            const errText = String(writeErr?.message || writeErr);
                            if (errText.toLowerCase().includes('exception 0x4')) {
                                writeBlockedPatterns.push(p);
                                // Jika pattern kedua langsung kena 0x04 juga, kemungkinan unit terkunci (Co.Wr=DIS.A / Lock=ON / Mode FIX)
                                if (writeBlockedPatterns.length >= 2) break;
                                continue;
                            }
                            throw writeErr;
                        }
                    }
                    const config = await modbusReadHoldingRegisters(target.shared.port, target.slave, 200, 9);
                    const steps = await modbusReadHoldingRegisters(target.shared.port, target.slave, 209, 40);
                    await saveScannedPattern(p, config, steps);
                }

                if (writeBlockedPatterns.length > 0) {
                    setScanMessage({
                        text: `TN Autonics menolak perpindahan pattern (Exception 0x04). Pattern aktif PTN.${originalPattern} tetap dipindai (${saved} baru, ${overwritten} diperbarui). Untuk scan semua Pattern 0–9, pastikan di panel TN Autonics: Mode = PROG, Communication Write (Co.Wr) = EN.A, Lock/Password = OFF, dan status = STOP.`,
                        type: 'error',
                    });
                } else {
                    setScanMessage({
                        text: `Scan USB selesai: ${saved} tersimpan${overwritten > 0 ? `, ${overwritten} ditimpa` : ''}${skipped > 0 ? `, ${skipped} dilewati` : ''}.`,
                        type: 'success',
                    });
                }
                if (saved > 0 || overwritten > 0 || writeBlockedPatterns.length === 0) {
                    router.reload();
                }
            } catch (error: any) {
                const msg = error.response?.data?.message || error.response?.data?.error || error.message || 'Gagal memindai pattern via USB.';
                setScanMessage({ text: msg, type: 'error' });
            } finally {
                if (target.shared) {
                    if (currentActivePattern !== originalPattern) {
                        await modbusWriteSingleRegister(target.shared.port, target.slave, 204, originalPattern).catch(() => undefined);
                    }
                    if (switchedModeToProg && originalMode !== null) {
                        await modbusWriteSingleRegister(target.shared.port, target.slave, 6, originalMode).catch(() => undefined);
                    }
                }
                setIsScanning(false);
            }
            return;
        }

        setIsScanning(true);
        setScanMessage({ text: 'Proses pemindaian sedang berjalan... Harap tunggu hingga 15 detik.', type: 'info' });

        try {
            const response = await axios.post(route('tn.recipes.scan-all'), { tn_id: targetController });
            setScanMessage({ text: response.data.message, type: 'success' });
            router.reload();
        } catch (error: any) {
            const msg = error.response?.data?.error || 'Gagal memindai pattern.';
            setScanMessage({ text: msg, type: 'error' });
        } finally {
            setIsScanning(false);
        }
    };

    return (
        <AuthenticatedLayout
            header={
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between max-w-7xl mx-auto">
                    <div>
                        <h1 className="text-2xl font-black tracking-tight text-slate-900">Manajemen Pattern</h1>
                        <p className="text-sm font-semibold text-slate-600">Kelola, simpan, dan tulis profil sterilisasi langsung ke controller retort</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                        <Link
                            href={route('tn.recipes.create')}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-900 hover:bg-blue-800 text-white text-xs font-black px-4 py-2.5 shadow-md transition-all border border-blue-800"
                        >
                            <svg className="w-4 h-4 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M12 4v16m8-8H4" />
                            </svg>
                            Tambah Pattern
                        </Link>
                        <button
                            onClick={handleAutoScan}
                            disabled={isScanning || (!selectedController && !activeTnId && controllers.length === 0)}
                            className="inline-flex items-center rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 hover:from-yellow-300 hover:to-amber-400 text-slate-950 text-xs font-black px-5 py-2.5 shadow-md transition-all border-none disabled:opacity-50"
                        >
                            {isScanning ? (
                                <>
                                    <svg className="mr-2 h-4 w-4 animate-spin text-slate-950" viewBox="0 0 24 24">
                                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                                    </svg>
                                    Scanning...
                                </>
                            ) : (
                                'Auto Scan All Patterns'
                            )}
                        </button>
                    </div>
                </div>
            }
        >
            <Head title="Manajemen Pattern" />

            <div className="py-8 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                <div className={`mb-6 rounded-2xl p-4 text-xs font-extrabold border ${usbConnected ? 'bg-emerald-50 text-emerald-900 border-emerald-300' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                    {usbConnected
                        ? 'USB terhubung — tulis & scan pattern langsung via browser (tanpa lewat VPS).'
                        : 'USB belum terhubung — tulis & scan akan lewat server. Untuk USB laptop, hubungkan dulu di halaman Monitoring.'}
                </div>
                {scanMessage.text && (
                    <div className={`mb-6 rounded-2xl p-4 text-xs font-extrabold border ${
                        scanMessage.type === 'error' ? 'bg-rose-100 text-rose-900 border-rose-300' :
                        scanMessage.type === 'success' ? 'bg-amber-100 text-amber-950 border-amber-400' :
                        'bg-blue-100 text-blue-900 border-blue-300'
                    }`}>
                        <p>{scanMessage.text}</p>
                    </div>
                )}

                {recipes.length === 0 ? (
                    <div className="rounded-3xl border border-dashed border-slate-300 p-16 text-center text-slate-500 bg-white/90 shadow-sm backdrop-blur-xl">
                        <p className="text-xl font-black text-slate-900">Belum ada pattern ditemukan.</p>
                        <p className="text-xs font-semibold text-slate-500 mt-1">Mulai dengan memindai dari perangkat controller atau buat pattern baru secara manual.</p>
                        <div className="mt-6 flex justify-center">
                            <Link
                                href={route('tn.recipes.create')}
                                className="inline-flex items-center gap-2 rounded-xl bg-blue-900 hover:bg-blue-800 text-white text-xs font-black px-5 py-2.5 shadow-md transition-all border border-blue-800"
                            >
                                <svg className="w-4 h-4 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M12 4v16m8-8H4" />
                                </svg>
                                Buat Pattern Baru
                            </Link>
                        </div>
                    </div>
                ) : (
                    <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
                        {recipes.map(recipe => (
                            <div key={recipe.id} className="flex flex-col justify-between rounded-3xl bg-white p-6 shadow-lg border border-slate-200/90 transition-all hover:shadow-xl backdrop-blur-xl">
                                <div>
                                    <div className="flex items-center justify-between gap-2 mb-4 pb-3 border-b border-slate-100">
                                        <h3 className="text-lg font-black text-slate-900 truncate" title={recipe.name}>
                                            {recipe.name}
                                        </h3>
                                        <span className="shrink-0 rounded-lg bg-amber-100 border border-amber-300 px-2.5 py-1 text-xs font-black text-amber-900">
                                            {recipe.status}
                                        </span>
                                    </div>
                                    <div className="space-y-2 text-xs font-semibold text-slate-600">
                                        <div className="flex justify-between items-center">
                                            <span className="text-slate-500">Kode Pattern:</span>
                                            <span className="font-mono font-bold text-slate-900 bg-slate-100 px-2 py-0.5 rounded">{recipe.recipe_code || 'N/A'}</span>
                                        </div>
                                        <div className="flex justify-between items-center">
                                            <span className="text-slate-500">Jumlah Step:</span>
                                            <span className="font-mono font-bold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">{recipe.step_count || (recipe.steps ? recipe.steps.length : 0)} steps</span>
                                        </div>
                                        <div className="flex justify-between items-center">
                                            <span className="text-slate-500">Satuan Waktu:</span>
                                            <span className="font-mono font-bold text-slate-800">{recipe.time_unit || 'N/A'}</span>
                                        </div>
                                        <div className="flex justify-between items-center">
                                            <span className="text-slate-500">Dibuat:</span>
                                            <span className="text-slate-700">{new Date(recipe.created_at).toLocaleDateString()}</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="mt-6 pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                                    <button
                                        onClick={() => {
                                            if (confirm('Hapus pattern ini?')) {
                                                router.delete(route('tn.recipes.destroy', recipe.id));
                                            }
                                        }}
                                        className="text-xs font-extrabold text-rose-700 hover:text-rose-900 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-3 py-2 rounded-xl transition-colors"
                                    >
                                        Hapus
                                    </button>
                                    <div className="flex items-center gap-2">
                                        <button
                                            onClick={() => handleApplyPattern(recipe.id, recipe.name)}
                                            disabled={applyingId === recipe.id}
                                            className="text-xs font-black text-amber-950 bg-gradient-to-r from-amber-400 to-yellow-400 hover:from-yellow-300 hover:to-amber-400 shadow-sm px-3.5 py-2 rounded-xl transition-all disabled:opacity-50"
                                            title="Tulis parameter pattern ini ke memori hardware TN Autonics"
                                        >
                                            {applyingId === recipe.id ? 'Menulis...' : 'Tulis ke TN Autonics'}
                                        </button>
                                        <Link href={route('tn.recipes.edit', recipe.id)} className="text-xs font-extrabold text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-3.5 py-2 rounded-xl transition-colors">
                                            Edit
                                        </Link>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* Popup pattern identik: nama sama ditemukan saat scan */}
            {dupPrompt && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4">
                    <div className="w-full max-w-md rounded-3xl bg-white p-7 shadow-2xl border border-slate-200">
                        <div className="flex items-center gap-3">
                            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-r from-amber-400 to-yellow-500 text-slate-950 text-xl font-black shadow-md">
                                !
                            </div>
                            <div>
                                <h2 className="text-lg font-black text-slate-900">Pattern identik ditemukan</h2>
                                <p className="text-xs font-semibold text-slate-500">Nama yang sama sudah tersimpan di database.</p>
                            </div>
                        </div>
                        <div className="mt-5 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs font-semibold text-slate-700 space-y-2">
                            <div className="flex justify-between">
                                <span className="text-slate-500">Nama</span>
                                <span className="font-mono font-bold text-slate-900 text-right">{dupPrompt.existing.name}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-500">Tersimpan (ID #{dupPrompt.existing.id})</span>
                                <span className="font-bold text-blue-700">{dupPrompt.existing.step_count} step</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-500">Hasil scan baru (PTN.{dupPrompt.pattern})</span>
                                <span className="font-bold text-amber-700">{dupPrompt.newSteps} step</span>
                            </div>
                        </div>
                        <div className="mt-6 grid grid-cols-3 gap-2">
                            <button
                                type="button"
                                onClick={() => dupPrompt.resolve('overwrite')}
                                className="rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 hover:from-yellow-300 hover:to-amber-400 px-3 py-2.5 text-xs font-black text-slate-950 shadow-md transition-all"
                            >
                                Timpa
                            </button>
                            <button
                                type="button"
                                onClick={() => dupPrompt.resolve('create')}
                                className="rounded-xl bg-blue-600 hover:bg-blue-500 px-3 py-2.5 text-xs font-black text-white shadow-md transition-all"
                            >
                                Simpan Baru
                            </button>
                            <button
                                type="button"
                                onClick={() => dupPrompt.resolve('skip')}
                                className="rounded-xl border border-slate-300 bg-white hover:bg-slate-100 px-3 py-2.5 text-xs font-black text-slate-700 transition-all"
                            >
                                Lewati
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </AuthenticatedLayout>
    );
}
