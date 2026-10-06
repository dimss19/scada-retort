import React, { useEffect, useState } from 'react';
import { Usb, PlugZap, Unplug } from 'lucide-react';
import {
    isWebSerialSupported,
    getGrantedPorts,
    requestSerialPort,
    describeSerialPort,
    ensurePortOpen,
    closeSerialPort,
    testModbusConnection,
    getSharedBrowserConnection,
    setSharedBrowserConnection,
    getBrowserLogStats,
    subscribeBrowserLogStats,
    subscribeSharedBrowserConnection,
} from './webSerialModbus';

interface Props {
    controllerId: number;
    slaveId: number;
}

/**
 * Bar koneksi USB (Web Serial) untuk halaman Monitoring Dashboard.
 * Tanpa install apapun: pilih USB langsung dari Chrome, scan, test.
 * Logging 1 detik dijalankan BrowserLoggerHost (layout) sehingga tetap
 * jalan walau pindah halaman — bar ini hanya menampilkan statusnya.
 */
export default function BrowserConnectionBar({ controllerId, slaveId }: Props) {
    const supported = isWebSerialSupported();
    const [shared, setShared] = useState(getSharedBrowserConnection());
    const [stats, setStats] = useState(getBrowserLogStats());
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<string | null>(null);
    const [msgOk, setMsgOk] = useState(true);

    useEffect(() => subscribeSharedBrowserConnection(() => setShared(getSharedBrowserConnection())), []);
    useEffect(() => subscribeBrowserLogStats(() => setStats(getBrowserLogStats())), []);

    // Logging milik host global; bar ini hanya mencerminkan statusnya
    // untuk controller yg sedang dibuka.
    const logging = stats.active && stats.controllerId === controllerId;

    const note = (text: string, ok: boolean) => {
        setMsg(text);
        setMsgOk(ok);
    };

    const handlePick = async () => {
        setBusy(true);
        try {
            const port = await requestSerialPort();
            if (!port) {
                note('Pemilihan USB dibatalkan.', false);
                return;
            }
            await ensurePortOpen(port);
            const granted = await getGrantedPorts();
            const idx = granted.indexOf(port);
            // Verifikasi langsung: baca PV
            const slaves = [slaveId, 1, 2, 3].filter((v, i, a) => a.indexOf(v) === i);
            let lastErr = '';
            for (const s of slaves) {
                try {
                    const { pv } = await testModbusConnection(port, s);
                    const label = `${describeSerialPort(port, idx >= 0 ? idx : 0)} (slave ${s})`;
                    setSharedBrowserConnection({ port, label, slave: s, pv, connectedAt: Date.now(), controllerId });
                    note(`Terhubung: ${label}${pv !== null ? ` — PV ${pv.toFixed(1)} °C` : ''}.`, true);
                    return;
                } catch (e: any) {
                    lastErr = e?.message || String(e);
                }
            }
            note(`USB dipilih tapi tidak merespons Modbus: ${lastErr}`, false);
        } catch (e: any) {
            note(`Gagal memilih USB: ${e?.message || e}`, false);
        } finally {
            setBusy(false);
        }
    };

    const handleTest = async () => {
        if (!shared) {
            note('Belum ada USB terhubung.', false);
            return;
        }
        setBusy(true);
        try {
            const { pv } = await testModbusConnection(shared.port, shared.slave);
            setSharedBrowserConnection({ ...shared, pv });
            note(`Koneksi OK${pv !== null ? ` — PV ${pv.toFixed(1)} °C` : ''}.`, true);
        } catch (e: any) {
            note(`Test gagal: ${e?.message || e}`, false);
        } finally {
            setBusy(false);
        }
    };

    const handleDisconnect = async () => {
        if (shared) {
            try {
                await closeSerialPort(shared.port);
            } catch {
                // abaikan
            }
            setSharedBrowserConnection(null);
            note('USB diputus.', true);
        }
    };

    if (!supported) {
        return (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 px-5 py-3.5 text-xs font-semibold text-amber-800">
                Koneksi USB langsung butuh <b>Chrome / Edge desktop</b>. Buka halaman ini di Chrome untuk pilih USB RS485 tanpa install.
            </div>
        );
    }

    return (
        <div className="rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
            <div className="flex flex-wrap items-center gap-3">
                <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-black border ${
                        shared
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                            : 'bg-slate-100 text-slate-500 border-slate-200'
                    }`}
                >
                    <span className={`h-2 w-2 rounded-full ${shared ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`}></span>
                    {shared ? 'USB TERHUBUNG' : 'USB BELUM TERHUBUNG'}
                </span>
                {shared && (
                    <span className="font-mono text-xs font-bold text-slate-700">
                        {shared.label}
                        {logging ? (
                            <span className="ml-2 text-emerald-700">● LOG {stats.count} data (1 detik)</span>
                        ) : (
                            <span className="ml-2 text-amber-600">○ logging berhenti</span>
                        )}
                        {(() => {
                            const livePv =
                                logging && stats.pv !== null && stats.pv !== undefined
                                    ? stats.pv / 10
                                    : shared.pv;
                            return livePv !== null && livePv !== undefined ? (
                                <span className="ml-2 text-slate-500">PV {livePv.toFixed(1)} °C</span>
                            ) : null;
                        })()}
                    </span>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={handlePick}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 px-4 py-2 text-xs font-black text-slate-950 shadow-sm transition-all"
                    >
                        <Usb size={14} /> {busy ? 'Proses...' : shared ? 'Ganti USB' : 'Pilih USB'}
                    </button>
                    {shared && (
                        <>
                            <button
                                type="button"
                                onClick={handleTest}
                                disabled={busy}
                                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-blue-50 disabled:opacity-50 px-4 py-2 text-xs font-black text-slate-700 transition-all"
                            >
                                <PlugZap size={14} /> Test
                            </button>
                            <button
                                type="button"
                                onClick={handleDisconnect}
                                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 hover:bg-rose-100 px-4 py-2 text-xs font-black text-rose-700 transition-all"
                            >
                                <Unplug size={14} /> Putus
                            </button>
                        </>
                    )}
                </div>
            </div>
            {msg && (
                <p className={`mt-2.5 text-xs font-semibold ${msgOk ? 'text-emerald-700' : 'text-rose-600'}`}>{msg}</p>
            )}
            {shared && stats.lastError && stats.controllerId === controllerId && (
                <p className="mt-2 text-xs font-semibold text-amber-600">Logging: {stats.lastError}</p>
            )}
            {shared && shared.controllerId !== controllerId && (
                <p className="mt-2 text-xs font-semibold text-amber-600">
                    USB ini terhubung untuk controller #{shared.controllerId} (logging tetap jalan ke sana).
                    Klik <b>Ganti USB</b> untuk memakai USB di controller ini.
                </p>
            )}
            {!shared && !msg && (
                <p className="mt-2 text-xs text-slate-500">
                    Colok USB RS485 ke laptop ini, klik <b>Pilih USB</b> → pilih converter-nya di popup Chrome. Pindah laptop = ulangi di laptop itu.
                </p>
            )}
        </div>
    );
}
