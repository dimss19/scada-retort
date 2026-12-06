import React, { useEffect, useState } from 'react';
import { Usb, PlugZap, Unplug } from 'lucide-react';
import {
    isWebSerialSupported,
    requestSerialPort,
    getGrantedPorts,
    getPortUsbIds,
    describeSerialPort,
    ensurePortOpen,
    disconnectSharedBrowserConnection,
    testModbusConnection,
    connectAndEnsureMaxBaud,
    getSharedBrowserConnection,
    setSharedBrowserConnection,
    getBrowserLogStats,
    subscribeBrowserLogStats,
    subscribeSharedBrowserConnection,
    isSensorFaultRaw,
    scalePvByDp,
} from './webSerialModbus';

interface Props {
    controllerId: number;
    slaveId: number;
}

type Health = 'idle' | 'live' | 'reconnecting' | 'stale' | 'other';

/**
 * Bar koneksi USB (Web Serial) — tema gelap + aksen kuning khas sistem.
 * Status badge mengikuti KESEHATAN aktual (baca terakhir), bukan sekadar
 * "pernah pilih USB": kabel dicabut → badge merah walau port pernah dipilih.
 * Logging 1 detik dijalankan BrowserLoggerHost (layout).
 */
export default function BrowserConnectionBar({ controllerId, slaveId }: Props) {
    const supported = isWebSerialSupported();
    const [shared, setShared] = useState(getSharedBrowserConnection());
    const [stats, setStats] = useState(getBrowserLogStats());
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<string | null>(null);
    const [msgOk, setMsgOk] = useState(true);
    const [, setNow] = useState(0);

    useEffect(() => subscribeSharedBrowserConnection(() => setShared(getSharedBrowserConnection())), []);
    useEffect(() => subscribeBrowserLogStats(() => setStats(getBrowserLogStats())), []);
    // Re-render tiap detik agar badge stale ter-update walau tak ada pesan baru.
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, []);
    const [tabHidden, setTabHidden] = useState<boolean>(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
    useEffect(() => {
        const onVis = () => setTabHidden(document.visibilityState === 'hidden');
        document.addEventListener('visibilitychange', onVis);
        return () => document.removeEventListener('visibilitychange', onVis);
    }, []);

    const logging = stats.active && stats.controllerId === controllerId;
    const isReconnecting = stats.reconnecting && stats.controllerId === controllerId;
    const freshRead = stats.lastReadAt !== null && Date.now() - stats.lastReadAt < 4000;

    const health: Health = isReconnecting
        ? 'reconnecting'
        : !shared
          ? 'idle'
          : shared.controllerId !== controllerId
            ? 'other'
            : logging && freshRead
              ? 'live'
              : 'stale';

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
            try {
                await ensurePortOpen(port);
            } catch (e: any) {
                note(`USB tidak bisa DIBUKA (${e?.name || 'error'}): ${(e?.message || e)}. Kemungkinan dipakai aplikasi lain (tutup Arduino/TN Monitor/agent) lalu cabut-colok USB dan coba lagi.`, false);
                return;
            }
            const granted = await getGrantedPorts();
            const idx = granted.indexOf(port);
            // Scanning otomatis: cek 115200 bps dulu; jika masih default 9600 bps, ubah otomatis ke 115200 bps.
            const slaves = [slaveId, 1, 2, 3].filter((v, i, a) => a.indexOf(v) === i);
            try {
                const res = await connectAndEnsureMaxBaud(port, slaves, (status) => note(status, true));
                const ids = getPortUsbIds(port);
                const label = `${describeSerialPort(port, idx >= 0 ? idx : 0)} (slave ${res.slave})`;
                setSharedBrowserConnection({
                    port,
                    label,
                    slave: res.slave,
                    pv: res.pv,
                    baudRate: res.baudRate,
                    usbVendorId: ids.usbVendorId,
                    usbProductId: ids.usbProductId,
                    portIndex: idx >= 0 ? idx : 0,
                    connectedAt: Date.now(),
                    controllerId,
                });
                const pvText = res.pv !== null ? ` — PV ${res.pv.toFixed(Math.max(1, res.dp))} °C` : '';
                if (res.upgraded) {
                    note(
                        `Terhubung: ${label} — Baudrate TN Autonics otomatis diubah dari 9600 → 115200 bps (RSw.t 5 ms)${pvText}.`,
                        true,
                    );
                } else if (res.warning) {
                    note(`Terhubung: ${label} (${res.baudRate} bps)${pvText}. ${res.warning}`, false);
                } else {
                    note(`Terhubung: ${label} (${res.baudRate} bps)${pvText}.`, true);
                }
            } catch (e: any) {
                note(
                    `USB terbuka tapi controller DIAM: ${e?.message || e} Cek kabel A/B tidak tertukar, power controller ON, dan slave ID benar.`,
                    false,
                );
            }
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
        if (shared || isReconnecting) {
            await disconnectSharedBrowserConnection();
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

    const badge = {
        idle: 'bg-slate-100 text-slate-500 border-slate-200',
        live: 'bg-emerald-50 text-emerald-700 border-emerald-300',
        reconnecting: 'bg-amber-50 text-amber-700 border-amber-300',
        stale: 'bg-rose-50 text-rose-700 border-rose-200',
        other: 'bg-amber-50 text-amber-700 border-amber-300',
    }[health];
    const dot = {
        idle: 'bg-slate-400',
        live: 'bg-emerald-500 animate-pulse',
        reconnecting: 'bg-amber-500 animate-ping',
        stale: 'bg-rose-500',
        other: 'bg-amber-500',
    }[health];
    const badgeText = {
        idle: 'USB BELUM TERHUBUNG',
        live: 'USB TERHUBUNG',
        reconnecting: 'MENYAMBUNG ULANG USB...',
        stale: 'USB TERPUTUS',
        other: 'USB MILIK CONTROLLER LAIN',
    }[health];

    return (
        <div className="rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
            <div className="flex flex-wrap items-center gap-3">
                <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-black border tracking-wider ${badge}`}>
                    <span className={`h-2 w-2 rounded-full ${dot}`}></span>
                    {badgeText}
                </span>
                {shared && (
                    <span className="font-mono text-xs font-bold text-slate-700">
                        {shared.label}
                        {health === 'live' && (
                            <span className="ml-2 text-emerald-700">
                                {stats.recording
                                    ? `● BACA ${stats.readHz} Hz · LOG ${stats.count} data (1 detik) · ${stats.baudRate} bps`
                                    : `● BACA ${stats.readHz} Hz · STANDBY · ${stats.baudRate} bps`}
                            </span>
                        )}
                        {health === 'reconnecting' && (
                            <span className="ml-2 text-amber-700">
                                ◌ USB tersenggol/terputus — menyambung ulang otomatis ke USB yang sama...
                            </span>
                        )}
                        {health === 'stale' && (
                            <span className="ml-2 text-rose-600">○ tidak ada data &gt; 4 detik — cek kabel / colok ulang</span>
                        )}
                        {(() => {
                            if (logging && stats.pv !== null && stats.pv !== undefined) {
                                if (isSensorFaultRaw(stats.pv)) {
                                    const fault = stats.pv === 31000 ? 'OPEN' : stats.pv === 30000 ? 'HHHH' : 'LLLL';
                                    return <span className="ml-2 text-rose-600 font-black">PV {fault}</span>;
                                }
                                const scaled = scalePvByDp(stats.pv, stats.decimalPoint);
                                return scaled !== null ? (
                                    <span className="ml-2 text-amber-700">PV {scaled.toFixed(Math.max(1, stats.decimalPoint))} °C</span>
                                ) : null;
                            }
                            return shared.pv !== null && shared.pv !== undefined ? (
                                <span className="ml-2 text-amber-700">PV {shared.pv.toFixed(1)} °C</span>
                            ) : null;
                        })()}
                    </span>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={handlePick}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 hover:from-yellow-300 hover:to-amber-400 disabled:opacity-50 px-4 py-2 text-xs font-black text-slate-950 shadow-md transition-all"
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
            {shared && logging && tabHidden && (
                <p className="mt-2 text-xs font-semibold text-amber-600">
                    Tab ini tersembunyi — Chrome membatasi timer sehingga logging bisa melambat.
                    Biarkan tab monitoring terbuka agar data 1 detik terjaga.
                </p>
            )}
            {health === 'other' && (
                <p className="mt-2 text-xs font-semibold text-amber-600">
                    USB ini terhubung untuk controller #{shared?.controllerId} (logging tetap jalan ke sana).
                    Klik <b>Ganti USB</b> untuk memakai USB di controller ini.
                </p>
            )}
            {health === 'idle' && !msg && (
                <p className="mt-2 text-xs text-slate-500">
                    Colok USB RS485 ke laptop ini, klik <b className="text-amber-700">Pilih USB</b> → pilih converter-nya di popup Chrome. Pindah laptop = ulangi di laptop itu.
                    <br />Tidak muncul di daftar? Install driver USB (CH340/CP210x) dulu — file installer ada di folder <span className="font-mono">drivers/</span> project ini.
                </p>
            )}
        </div>
    );
}
