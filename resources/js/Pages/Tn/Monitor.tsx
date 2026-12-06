import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PageProps } from '@/types';
import { TnController } from '@/types/tn';
import RetortMonitorShell from '@/Components/Tn/RetortMonitorShell';
import { deduplicateLogsBySecond } from '@/Components/History/historyHelpers';
import { buildRetortTelemetry } from './retortTelemetry';
import {
    getBrowserLogStats,
    subscribeBrowserLogStats,
} from '@/Components/Tn/webSerialModbus';

interface Props extends PageProps {
    controller: TnController & {
        communication?: string;
        polling_interval?: number;
        machine?: { machine_name: string };
    };
    latestReading: any;
}

type MonitorTab = 'monitor' | 'scada';

export default function Monitor({ controller, latestReading: initialReading }: Props) {
    const pollIntervalMs = Math.max(1000, controller.polling_interval ?? 1000);
    const staleAfterMs = Math.max(10000, pollIntervalMs * 10);
    const getReadingTimestamp = (value: any) => value?.created_at ?? value?.timestamp ?? null;
    const timestampToMs = (timestamp: any): number | false => {
        if (!timestamp) return false;
        const time = new Date(timestamp).getTime();
        return Number.isFinite(time) ? time : false;
    };
    const isFreshTimestamp = (timestamp: any) => {
        const time = timestampToMs(timestamp);
        return time !== false && Date.now() - time <= staleAfterMs;
    };

    const [reading, setReading] = useState(initialReading);
    const [history, setHistory] = useState<any[]>([]);
    const [activeTab, setActiveTab] = useState<MonitorTab>(() => {
        if (typeof window !== 'undefined') {
            const params = new URLSearchParams(window.location.search);
            if (params.get('tab') === 'scada') return 'scada';
        }
        return 'monitor';
    });

    const handleTabChange = (tab: MonitorTab) => {
        setActiveTab(tab);
        if (typeof window !== 'undefined') {
            const url = new URL(window.location.href);
            if (tab === 'scada') {
                url.searchParams.set('tab', 'scada');
            } else {
                url.searchParams.delete('tab');
            }
            window.history.replaceState({}, '', url.toString());
        }
    };
    const [isLiveOnline, setIsLiveOnline] = useState(Boolean(
        controller.is_online || isFreshTimestamp(getReadingTimestamp(initialReading)),
    ));
    const [processId, setProcessId] = useState<number | null>(null);
    const [processStart, setProcessStart] = useState<string | null>(null);
    const lastSeenAtRef = useRef<number | false>(timestampToMs(getReadingTimestamp(initialReading)));
    const processIdRef = useRef<number | null>(null);
    const processStartRef = useRef<string | null>(null);

    useEffect(() => {
        let isMounted = true;
        lastSeenAtRef.current = timestampToMs(getReadingTimestamp(initialReading));

        const applyReading = (newReading: any, appendHistory = true) => {
            if (!isMounted || !newReading) return;

            const timestamp = getReadingTimestamp(newReading);
            const timestampMs = timestampToMs(timestamp);
            lastSeenAtRef.current = timestampMs !== false ? timestampMs : Date.now();
            setIsLiveOnline(timestampMs === false || Date.now() - (timestampMs || Date.now()) <= staleAfterMs);
            setReading(newReading);

            if (appendHistory) {
                setHistory((previous) => {
                    const next = deduplicateLogsBySecond([...previous, newReading]);
                    return next.length > 1800 ? next.slice(next.length - 1800) : next;
                });
            }
        };

        const hasFreshUsbLive = () => {
            const st = getBrowserLogStats();
            return (
                st.active &&
                st.controllerId === controller.id &&
                st.latestSample !== null &&
                st.lastReadAt !== null &&
                Date.now() - st.lastReadAt <= 2500
            );
        };

        const loadReadings = async (replaceLatest = false, since?: string | null) => {
            try {
                let url = route('tn.readings', controller.id) as string;
                const activeSince = since ?? processStartRef.current;
                if (activeSince) url += `?since=${encodeURIComponent(activeSince)}`;
                const response = await fetch(url, {
                    headers: { Accept: 'application/json' },
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);

                const data = await response.json();
                if (!isMounted || !Array.isArray(data)) return;

                const deduped = deduplicateLogsBySecond(data);
                setHistory(deduped);
                const latest = deduped[deduped.length - 1];

                if (latest && (replaceLatest || !hasFreshUsbLive())) {
                    const timestamp = getReadingTimestamp(latest);
                    const timestampMs = timestampToMs(timestamp);
                    lastSeenAtRef.current = timestampMs;
                    setIsLiveOnline(timestampMs !== false ? (Date.now() - timestampMs <= staleAfterMs) : Boolean(controller.is_online));
                    setReading(latest);
                }
            } catch {
                if (isMounted && !hasFreshUsbLive()) setIsLiveOnline(false);
            }
        };

        // Deteksi proses baru: kalau ada history aktif yg id-nya beda,
        // reset tampilan (grafik + log) agar hanya berisi proses berjalan.
        const checkProcess = async () => {
            try {
                const response = await fetch(route('tn.active-history', controller.id), {
                    headers: { Accept: 'application/json' },
                });
                if (!response.ok || !isMounted) return;
                const data = await response.json();
                const active = data?.active ?? null;
                if (active && active.id !== processIdRef.current) {
                    processIdRef.current = active.id;
                    processStartRef.current = active.start_time;
                    setProcessId(active.id);
                    setProcessStart(active.start_time);
                    setHistory([]);
                    await loadReadings(true, active.start_time);
                } else if (!active && processIdRef.current !== null) {
                    // Proses selesai: biarkan data terakhir tampil (beku).
                    processIdRef.current = null;
                    processStartRef.current = null;
                    setProcessId(null);
                    setProcessStart(null);
                }
            } catch {
                // abaikan — cek lagi di interval berikutnya
            }
        };

        checkProcess().finally(() => {
            if (isMounted && !processStartRef.current) loadReadings(true);
        });

        const echo = (window as any).Echo;
        const channel = echo?.channel(`tn.${controller.id}`);
        channel?.listen('.tn.data', (event: any) => {
            applyReading({
                pv: event.pv,
                sv: event.sv,
                heating_mv: event.heating_mv,
                cooling_mv: event.cooling_mv,
                run_status: event.run_status,
                auto_manual: event.auto_manual,
                at_running: event.at_running,
                out1_active: event.out1_active,
                out2_active: event.out2_active,
                alarms: event.alarms,
                alarm_bits: event.alarm_bits,
                event_bits: event.event_bits,
                pattern_current: event.pattern_current,
                step_current: event.step_current,
                process_time: event.process_time,
                rest_time: event.rest_time,
                created_at: event.timestamp,
                decimal_point: event.decimal_point,
            });
        });

        let lastUsbReadAt: number | null = null;
        const unsubscribeUsbLive = subscribeBrowserLogStats(() => {
            if (!isMounted) return;
            const st = getBrowserLogStats();
            if (!st.active || st.controllerId !== controller.id || !st.latestSample || !st.lastReadAt) return;
            if (st.lastReadAt === lastUsbReadAt) return;
            lastUsbReadAt = st.lastReadAt;
            const sample = st.latestSample;
            const isoTs = new Date(st.lastReadAt).toISOString();
            lastSeenAtRef.current = st.lastReadAt;
            setIsLiveOnline(true);
            setReading((prev: any) => {
                const alarmBits = typeof sample.alarm_bits === 'number'
                    ? sample.alarm_bits
                    : Number(prev?.alarm_bits ?? 0);
                return {
                    ...(prev ?? {}),
                    ...sample,
                    alarm_bits: alarmBits,
                    alarms: {
                        al1: Boolean(alarmBits & (1 << 0)),
                        al2: Boolean(alarmBits & (1 << 1)),
                        al3: Boolean(alarmBits & (1 << 2)),
                        al4: Boolean(alarmBits & (1 << 3)),
                        al5: Boolean(alarmBits & (1 << 4)),
                        al6: Boolean(alarmBits & (1 << 5)),
                    },
                    created_at: isoTs,
                };
            });
        });

        const refreshIntervalId = window.setInterval(() => {
            loadReadings();
        }, pollIntervalMs);

        const processIntervalId = window.setInterval(() => {
            checkProcess();
        }, 3000);

        const staleIntervalId = window.setInterval(() => {
            if (!isMounted) return;
            const lastSeenAt = lastSeenAtRef.current;
            setIsLiveOnline(lastSeenAt !== false && Date.now() - lastSeenAt <= staleAfterMs);
        }, 1000);

        return () => {
            isMounted = false;
            unsubscribeUsbLive();
            window.clearInterval(refreshIntervalId);
            window.clearInterval(processIntervalId);
            window.clearInterval(staleIntervalId);
            channel?.stopListening('.tn.data');
        };
    }, [controller.id, controller.polling_interval, initialReading]);

    const isOnline = isLiveOnline;
    const telemetry = useMemo(() => buildRetortTelemetry(reading, isOnline), [isOnline, reading]);
    const normalizedHistory = useMemo(() => history.map((item) => {
        const normalized = buildRetortTelemetry(item, true);
        return {
            ...item,
            pv: normalized.actualTemperature,
            sv: normalized.targetTemperature,
            decimal_point: 0,
        };
    }).filter((item) => item.pv !== null && item.sv !== null), [history]);

    const sensorData = isOnline && reading ? {
        pv: reading.pv,
        sv: reading.sv,
        heating_mv: reading.heating_mv,
        cooling_mv: reading.cooling_mv,
        run_status: reading.run_status,
        auto_manual: reading.auto_manual,
        at_running: reading.at_running,
        out1_active: reading.out1_active,
        out2_active: reading.out2_active,
        alarms: reading.alarms,
        pattern_current: reading.pattern_current,
        step_current: reading.step_current,
        process_time: reading.process_time,
        rest_time: reading.rest_time,
        decimal_point: reading.decimal_point,
        alarm_bits: reading.alarm_bits,
        controller_running: telemetry.running,
        alarm_active: telemetry.alarmActive,
        process_phase: telemetry.phase,
        actual_temperature: telemetry.actualTemperature,
        target_temperature: telemetry.targetTemperature,
    } : undefined;

    const lastUpdate = telemetry.timestamp
        ? new Date(telemetry.timestamp).toLocaleString('id-ID')
        : 'Belum ada data';

    return (
        <RetortMonitorShell
            controller={controller}
            telemetry={telemetry}
            history={normalizedHistory}
            sensorData={sensorData}
            isOnline={isOnline}
            lastUpdate={lastUpdate}
            activeTab={activeTab}
            processInfo={processId !== null ? { id: processId, start: processStart } : null}
            onTabChange={handleTabChange}
        />
    );
}
