import { useEffect, useRef } from 'react';
import {
    DEFAULT_BAUD,
    getPortBaudRate,
    getPortUsbIds,
    selectMatchingUsbPorts,
    isWebSerialSupported,
    isManualUsbDisconnect,
    getGrantedPorts,
    describeSerialPort,
    scanBrowserPorts,
    startBrowserLogging,
    getSharedBrowserConnection,
    setSharedBrowserConnection,
    getBrowserLogStats,
    setBrowserLogStats,
    subscribeSharedBrowserConnection,
    saveUsbSession,
    loadUsbSession,
} from './webSerialModbus';

interface ReconnectTarget {
    controllerId: number;
    slave: number;
    portIndex: number;
    usbVendorId?: number;
    usbProductId?: number;
}

/**
 * Host logger global — dipasang sekali di AuthenticatedLayout.
 * - Selama USB terhubung (shared), baca 20 Hz + logging 1 detik ke VPS tetap jalan
 *   walau user pindah halaman (monitoring -> historian -> dsb).
 * - Jika kabel USB tersenggol/terputus: otomatis menyambung ulang ke USB yang sama
 *   (VID/PID identik) lewat event Web Serial 'connect'/'disconnect' dan retry berkala,
 *   tanpa perlu klik "Pilih USB" lagi (kecuali user menekan tombol Putus).
 */
export default function BrowserLoggerHost() {
    const activePortRef = useRef<any | null>(null);
    const stopRef = useRef<(() => void) | null>(null);
    const wakeLockRef = useRef<any | null>(null);
    const lastTargetRef = useRef<ReconnectTarget | null>(null);
    const reconnectTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const reconnectInFlightRef = useRef(false);
    const unmountedRef = useRef(false);

    const stopReconnectTimer = () => {
        if (reconnectTimerRef.current !== null) {
            clearInterval(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
    };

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

    const attemptReconnectSameUsb = async () => {
        if (unmountedRef.current || reconnectInFlightRef.current || isManualUsbDisconnect()) return;
        const target = lastTargetRef.current;
        if (!target) return;
        if (activePortRef.current && getSharedBrowserConnection()?.port === activePortRef.current) {
            stopReconnectTimer();
            return;
        }

        reconnectInFlightRef.current = true;
        try {
            const ports = await getGrantedPorts();
            if (unmountedRef.current || isManualUsbDisconnect()) return;

            const candidates = selectMatchingUsbPorts(ports, {
                usbVendorId: target.usbVendorId,
                usbProductId: target.usbProductId,
                portIndex: target.portIndex,
            });
            if (candidates.length === 0) return;

            const slaves = [target.slave, 1, 2, 3].filter((v, i, a) => a.indexOf(v) === i);
            const found = await scanBrowserPorts(candidates, slaves);
            if (unmountedRef.current || isManualUsbDisconnect()) return;

            const grantedIdx = Math.max(0, ports.indexOf(found.port));
            const ids = getPortUsbIds(found.port);
            const label = `${describeSerialPort(found.port, grantedIdx)} (slave ${found.slave})`;

            stopReconnectTimer();
            setSharedBrowserConnection({
                port: found.port,
                label,
                slave: found.slave,
                pv: found.pv,
                baudRate: found.baudRate,
                usbVendorId: ids.usbVendorId ?? target.usbVendorId,
                usbProductId: ids.usbProductId ?? target.usbProductId,
                portIndex: grantedIdx,
                connectedAt: Date.now(),
                controllerId: target.controllerId,
            });
        } catch {
            // USB belum siap / masih tersenggol — coba lagi di siklus berikutnya
        } finally {
            reconnectInFlightRef.current = false;
        }
    };

    const enterReconnectMode = (reason?: string) => {
        if (unmountedRef.current || isManualUsbDisconnect()) return;
        const target = lastTargetRef.current;
        if (!target) return;

        // Hentikan loop baca pada handle lama yg sudah mati agar tidak rebutan bus
        stopRef.current?.();
        stopRef.current = null;
        activePortRef.current = null;

        setBrowserLogStats({
            active: true,
            reconnecting: true,
            readHz: 0,
            lastError: reason
                ? `USB tersenggol/terputus (${reason}) — menyambung ulang otomatis ke USB yang sama...`
                : 'USB tersenggol/terputus — menyambung ulang otomatis ke USB yang sama...',
            controllerId: target.controllerId,
        });

        // Segera coba reconnect, lalu ulangi tiap 1.5 detik sampai tersambung lagi
        void attemptReconnectSameUsb();
        if (reconnectTimerRef.current === null) {
            reconnectTimerRef.current = setInterval(() => {
                void attemptReconnectSameUsb();
            }, 1500);
        }
    };

    // Persistensi sesi USB + simpan target reconnect
    useEffect(
        () =>
            subscribeSharedBrowserConnection(() => {
                const cur = getSharedBrowserConnection();
                if (!cur) {
                    if (isManualUsbDisconnect()) {
                        lastTargetRef.current = null;
                        stopReconnectTimer();
                        saveUsbSession(null);
                    }
                    return;
                }
                const curIds = getPortUsbIds(cur.port);
                const usbVendorId = cur.usbVendorId ?? curIds.usbVendorId;
                const usbProductId = cur.usbProductId ?? curIds.usbProductId;
                lastTargetRef.current = {
                    controllerId: cur.controllerId,
                    slave: cur.slave,
                    portIndex: cur.portIndex ?? 0,
                    usbVendorId,
                    usbProductId,
                };
                getGrantedPorts()
                    .then((ports) => {
                        const portIndex = Math.max(0, ports.indexOf(cur.port));
                        if (lastTargetRef.current && lastTargetRef.current.controllerId === cur.controllerId) {
                            lastTargetRef.current.portIndex = portIndex;
                        }
                        saveUsbSession({
                            controllerId: cur.controllerId,
                            slave: cur.slave,
                            label: cur.label,
                            portIndex,
                            usbVendorId,
                            usbProductId,
                        });
                    })
                    .catch(() => undefined);
            }),
        [],
    );

    // Auto-reconnect setelah refresh halaman (ke USB yang sama)
    useEffect(() => {
        unmountedRef.current = false;
        (async () => {
            if (getSharedBrowserConnection() || isManualUsbDisconnect()) return;
            const session = loadUsbSession();
            if (!session) return;
            lastTargetRef.current = {
                controllerId: session.controllerId,
                slave: session.slave,
                portIndex: session.portIndex,
                usbVendorId: session.usbVendorId,
                usbProductId: session.usbProductId,
            };
            await attemptReconnectSameUsb();
        })();
        return () => {
            unmountedRef.current = true;
            stopReconnectTimer();
        };
    }, []);

    // Dengarkan event Web Serial hardware connect / disconnect (saat USB tersenggol!)
    useEffect(() => {
        if (!isWebSerialSupported()) return;
        const serial = (navigator as any).serial;
        if (!serial?.addEventListener) return;

        const handleDisconnect = (event: any) => {
            if (isManualUsbDisconnect()) return;
            const lostPort = event?.target ?? event?.port;
            if (activePortRef.current && (!lostPort || lostPort === activePortRef.current)) {
                enterReconnectMode('kabel USB terlepas');
            }
        };

        const handleConnect = () => {
            if (isManualUsbDisconnect() || !lastTargetRef.current) return;
            // USB baru tercolok / pulih setelah tersenggol -> langsung sambung ulang
            if (!activePortRef.current) {
                setTimeout(() => {
                    void attemptReconnectSameUsb();
                }, 250);
            }
        };

        serial.addEventListener('disconnect', handleDisconnect);
        serial.addEventListener('connect', handleConnect);
        return () => {
            serial.removeEventListener('disconnect', handleDisconnect);
            serial.removeEventListener('connect', handleConnect);
        };
    }, []);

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

    // Logger: tepat SATU loop per port. Guard ini penting — notifikasi
    // shared juga datang dari update PV/teks, bukan hanya ganti port.
    useEffect(
        () =>
            subscribeSharedBrowserConnection(() => {
                const cur = getSharedBrowserConnection();
                if (!cur) {
                    stopRef.current?.();
                    stopRef.current = null;
                    activePortRef.current = null;
                    releaseWakeLock();
                    if (isManualUsbDisconnect()) {
                        stopReconnectTimer();
                        setBrowserLogStats({
                            active: false,
                            reconnecting: false,
                            recording: false,
                            pv: null,
                            decimalPoint: 0,
                            readHz: 0,
                            baudRate: DEFAULT_BAUD,
                            latestSample: null,
                            lastReadAt: null,
                            lastError: null,
                            controllerId: null,
                        });
                    }
                    return;
                }
                if (cur.port === activePortRef.current) return; // loop sudah jalan pada handle port ini
                stopRef.current?.();
                stopReconnectTimer();
                activePortRef.current = cur.port;
                acquireWakeLock();

                const activeBaud = cur.baudRate ?? getPortBaudRate(cur.port);
                const csrf = (document.querySelector('meta[name="csrf-token"]') as any)?.content || '';
                const prevStats = getBrowserLogStats();
                const keepCount = prevStats.controllerId === cur.controllerId ? prevStats.count : 0;

                setBrowserLogStats({
                    active: true,
                    reconnecting: false,
                    recording: false,
                    count: keepCount,
                    pv: prevStats.controllerId === cur.controllerId ? prevStats.pv : null,
                    decimalPoint: prevStats.controllerId === cur.controllerId ? prevStats.decimalPoint : 0,
                    readHz: 0,
                    baudRate: activeBaud,
                    latestSample: null,
                    lastReadAt: Date.now(),
                    lastError: null,
                    controllerId: cur.controllerId,
                });

                const stop = startBrowserLogging({
                    postUrl: route('tn.ingest-reading', cur.controllerId),
                    getConnection: () => {
                        const c = getSharedBrowserConnection();
                        return c ? { port: c.port, slave: c.slave } : null;
                    },
                    readIntervalMs: 100,
                    logIntervalMs: 1000,
                    fullEveryNTicks: 10,
                    onlyLogWhenRecording: true,
                    csrfToken: csrf,
                    onTick: ({ count }) => {
                        // Hanya update stats — JANGAN setShared* di sini
                        // agar tidak memicu subscriber & melahirkan loop baru.
                        setBrowserLogStats({
                            active: true,
                            reconnecting: false,
                            count: keepCount + count,
                            lastError: null,
                            controllerId: cur.controllerId,
                        });
                    },
                    onRead: ({ sample, readHz, recording }) => {
                        setBrowserLogStats({
                            active: true,
                            reconnecting: false,
                            recording,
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
                    onLost: (reason) => {
                        enterReconnectMode(reason);
                    },
                });
                stopRef.current = stop;
            }),
        [],
    );

    return null;
}
