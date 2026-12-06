import { useEffect, useRef } from 'react';
import {
    DEFAULT_BAUD,
    getPortBaudRate,
    getGrantedPorts,
    describeSerialPort,
    scanBrowserPorts,
    startBrowserLogging,
    getSharedBrowserConnection,
    setSharedBrowserConnection,
    setBrowserLogStats,
    subscribeSharedBrowserConnection,
    saveUsbSession,
    loadUsbSession,
} from './webSerialModbus';

/**
 * Host logger global — dipasang sekali di AuthenticatedLayout.
 * - Selama USB terhubung (shared), logging 1 detik ke VPS tetap jalan
 *   walau user pindah halaman (monitoring -> historian -> dsb).
 * - Setelah refresh browser: sambung ulang otomatis ke USB yg sama
 *   (port yg sudah diizinkan Chrome tidak perlu pilih ulang).
 * Tidak menampilkan UI apa pun.
 */
export default function BrowserLoggerHost() {
    // Persistensi sesi USB
    useEffect(
        () =>
            subscribeSharedBrowserConnection(() => {
                const cur = getSharedBrowserConnection();
                if (!cur) {
                    saveUsbSession(null);
                    return;
                }
                const granted: Promise<any[]> = getGrantedPorts();
                granted
                    .then((ports) => {
                        saveUsbSession({
                            controllerId: cur.controllerId,
                            slave: cur.slave,
                            label: cur.label,
                            portIndex: Math.max(0, ports.indexOf(cur.port)),
                        });
                    })
                    .catch(() => undefined);
            }),
        [],
    );

    // Auto-reconnect setelah refresh
    useEffect(() => {
        let cancelled = false;
        (async () => {
            if (getSharedBrowserConnection()) return;
            const session = loadUsbSession();
            if (!session) return;
            let ports: any[] = [];
            try {
                ports = await getGrantedPorts();
            } catch {
                return;
            }
            if (ports.length === 0 || cancelled) return;
            const ordered = [
                ports[session.portIndex] ?? ports[0],
                ...ports.filter((_, i) => i !== session.portIndex),
            ].filter(Boolean);
            const slaves = [session.slave, 1, 2, 3].filter((v, i, a) => a.indexOf(v) === i);
            try {
                const found = await scanBrowserPorts(ordered, slaves);
                if (cancelled) return;
                const label = `${describeSerialPort(found.port, ports.indexOf(found.port))} (slave ${found.slave})`;
                setSharedBrowserConnection({
                    port: found.port,
                    label,
                    slave: found.slave,
                    pv: found.pv,
                    baudRate: found.baudRate,
                    connectedAt: Date.now(),
                    controllerId: session.controllerId,
                });
            } catch {
                // Perangkat dicabut / mati — biarkan user pilih ulang manual.
            }
        })();
        return () => {
            cancelled = true;
        };
    }, []);

    // Logger: tepat SATU loop per port. Guard ini penting — notifikasi
    // shared juga datang dari update PV/teks, bukan hanya ganti port.
    // Tanpa guard, setiap tick melahirkan loop baru (bacaan berlipat).
    const activePortRef = useRef<any | null>(null);
    const stopRef = useRef<(() => void) | null>(null);
    const wakeLockRef = useRef<any | null>(null);

    const acquireWakeLock = async () => {
        try {
            const wl = await (navigator as any).wakeLock?.request('screen');
            if (wl) {
                wakeLockRef.current = wl;
                wl.addEventListener?.('release', () => {
                    if (wakeLockRef.current === wl) wakeLockRef.current = null;
                });
            }
        } catch {
            // HP/browser lama: abaikan, logging tetap jalan saat tab aktif
        }
    };

    const releaseWakeLock = async () => {
        try {
            await wakeLockRef.current?.release();
        } catch {
            // abaikan
        }
        wakeLockRef.current = null;
    };

    // Wake Lock lepas saat tab disembunyikan OS/browser — rebut saat kembali.
    useEffect(() => {
        const onVisible = () => {
            if (document.visibilityState === 'visible' && activePortRef.current && !wakeLockRef.current) {
                acquireWakeLock();
            }
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            document.removeEventListener('visibilitychange', onVisible);
            releaseWakeLock();
        };
    }, []);

    useEffect(
        () =>
            subscribeSharedBrowserConnection(() => {
                const cur = getSharedBrowserConnection();
                if (!cur) {
                    stopRef.current?.();
                    stopRef.current = null;
                    activePortRef.current = null;
                    releaseWakeLock();
                    setBrowserLogStats({
                        active: false,
                        pv: null,
                        decimalPoint: 0,
                        readHz: 0,
                        baudRate: DEFAULT_BAUD,
                        latestSample: null,
                        lastReadAt: null,
                        controllerId: null,
                    });
                    return;
                }
                if (cur.port === activePortRef.current) return; // loop sudah jalan
                stopRef.current?.();
                activePortRef.current = cur.port;
                acquireWakeLock();
                const activeBaud = cur.baudRate ?? getPortBaudRate(cur.port);
                const isFastBaud = activeBaud >= 38400;
                const csrf = (document.querySelector('meta[name="csrf-token"]') as any)?.content || '';
                setBrowserLogStats({
                    active: true,
                    count: 0,
                    pv: null,
                    decimalPoint: 0,
                    readHz: 0,
                    baudRate: activeBaud,
                    latestSample: null,
                    lastReadAt: null,
                    lastError: null,
                    controllerId: cur.controllerId,
                });
                const stop = startBrowserLogging({
                    postUrl: route('tn.ingest-reading', cur.controllerId),
                    getConnection: () => {
                        const c = getSharedBrowserConnection();
                        return c ? { port: c.port, slave: c.slave } : null;
                    },
                    readIntervalMs: isFastBaud ? 50 : 100,
                    logIntervalMs: 1000,
                    fullEveryNTicks: isFastBaud ? 20 : 10,
                    csrfToken: csrf,
                    onTick: ({ count }) => {
                        // Hanya update stats — JANGAN setShared* di sini
                        // agar tidak memicu subscriber & melahirkan loop baru.
                        setBrowserLogStats({ active: true, count, lastError: null, controllerId: cur.controllerId });
                    },
                    onRead: ({ sample, readHz }) => {
                        setBrowserLogStats({
                            active: true,
                            pv: sample.pv,
                            decimalPoint: sample.decimal_point ?? 0,
                            readHz,
                            baudRate: activeBaud,
                            latestSample: sample,
                            lastReadAt: Date.now(),
                            controllerId: cur.controllerId,
                        });
                    },
                    onError: (message) => {
                        setBrowserLogStats({ active: true, lastError: message, controllerId: cur.controllerId });
                    },
                });
                stopRef.current = stop;
            }),
        [],
    );

    return null;
}
