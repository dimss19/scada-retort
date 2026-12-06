export type RetortPhase = 'Offline' | 'Alarm' | 'Waiting' | 'Heating' | 'Holding' | 'Cooling' | 'Running';

export interface RetortTelemetry {
    actualTemperature: number | null;
    targetTemperature: number | null;
    heatingPercent: number | null;
    coolingPercent: number | null;
    running: boolean;
    automatic: boolean;
    heatingActive: boolean;
    coolingActive: boolean;
    out1Active?: boolean;
    out2Active?: boolean;
    atRunning?: boolean;
    sensorFault: string | null;
    activeAlarms: string[];
    activeEvents?: string[];
    alarmActive: boolean;
    phase: RetortPhase;
    pattern: number | null;
    step: number | null;
    processTime: number | null;
    remainingTime: number | null;
    timestamp: string | null;
}

export interface RetortEvent {
    id: string;
    timestamp: string | null;
    label: string;
    tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
}

const SENSOR_FAULTS: Record<number, string> = {
    31000: 'Sensor open / terputus',
    30000: 'Suhu melewati batas atas',
    [-30000]: 'Suhu melewati batas bawah',
};

export function toEngineeringValue(value: unknown, decimalPoint: unknown = 0): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || SENSOR_FAULTS[value]) {
        return null;
    }

    const decimals = typeof decimalPoint === 'number' && Number.isFinite(decimalPoint)
        ? Math.max(0, Math.min(4, Math.trunc(decimalPoint)))
        : 0;

    return value / Math.pow(10, decimals);
}

export function toOutputPercent(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.max(0, Math.min(100, value / 10));
}

export function getAlarmIds(reading: any): string[] {
    if (!reading) return [];

    // Prioritaskan alarm_bits (301012 / 301008 bit 10..15) agar live USB tidak tertutup objek alarms lama dari DB
    if (typeof reading.alarm_bits === 'number' && Number.isFinite(reading.alarm_bits)) {
        const bits = reading.alarm_bits;
        // TN Series mendukung maksimal 6 Alarm (AL1..AL6, 03_Discrete_Input.md / 04_Input_Register.md / 13_Alarm_Output.md)
        return Array.from({ length: 6 }, (_, index) => index)
            .filter((index) => (bits & (1 << index)) !== 0)
            .map((index) => `AL${index + 1}`);
    }

    if (reading.alarms && typeof reading.alarms === 'object') {
        return Object.entries(reading.alarms)
            .filter(([key, active]) => Boolean(active) && /^al[1-6]$/i.test(key))
            .map(([key]) => key.toUpperCase());
    }

    return [];
}

export function getEventIds(reading: any): string[] {
    if (!reading) return [];
    const bits = Number(reading.event_bits ?? 0);
    if (!Number.isFinite(bits)) return [];
    // TN Series mendukung 10 Event (EV0..EV9, 301011 / 12_Event_Parameter.md)
    return Array.from({ length: 10 }, (_, index) => index)
        .filter((index) => (bits & (1 << index)) !== 0)
        .map((index) => `EV${index}`);
}

export function buildRetortTelemetry(reading: any, isOnline: boolean): RetortTelemetry {
    const decimalPoint = reading?.decimal_point ?? 0;
    const actualTemperature = toEngineeringValue(reading?.pv, decimalPoint);
    const targetTemperature = toEngineeringValue(reading?.sv, decimalPoint);
    const heatingPercent = toOutputPercent(reading?.heating_mv);
    const coolingPercent = toOutputPercent(reading?.cooling_mv);
    const isAutoActive = reading && (reading.auto_manual === false || reading.auto_manual === 0 || reading.auto_manual === '0' || reading.auto_manual === 'false');

    // TN Modbus (301008 bit 8): 1 = STOP, 0 = RUN. Hormati bit hardware secara langsung.
    const isExplicitStop = reading?.run_status === true || reading?.run_status === 1 || reading?.run_status === '1' || reading?.run_status === 'true';
    const isExplicitRun = reading?.run_status === false || reading?.run_status === 0 || reading?.run_status === '0' || reading?.run_status === 'false';

    let isRunActive = false;
    if (isExplicitStop) {
        isRunActive = false;
    } else if (isExplicitRun) {
        isRunActive = true;
    } else if (reading) {
        isRunActive = Boolean(
            (heatingPercent !== null && heatingPercent > 0) ||
            (coolingPercent !== null && coolingPercent > 0) ||
            reading.out1_active ||
            reading.out2_active
        );
    }

    const running = Boolean(isOnline && reading && isRunActive);
    const automatic = Boolean(reading && isAutoActive);
    const out1Active = Boolean(reading?.out1_active);
    const out2Active = Boolean(reading?.out2_active);
    const atRunning = Boolean(reading?.at_running);
    const heatingActive = Boolean(running && (out1Active || (heatingPercent ?? 0) > 0));
    const coolingActive = Boolean(running && (out2Active || (coolingPercent ?? 0) > 0));
    const sensorFault = typeof reading?.pv === 'number' ? SENSOR_FAULTS[reading.pv] ?? null : null;
    const activeAlarms = getAlarmIds(reading);
    const activeEvents = getEventIds(reading);
    const alarmActive = Boolean(sensorFault || activeAlarms.length > 0);

    // Cek Holding (PV dalam ±1°C dari SV) SEBELUM Heating agar saat sterilisasi tidak terkunci di 'Heating'
    let phase: RetortPhase = 'Waiting';
    if (!isOnline) phase = 'Offline';
    else if (alarmActive) phase = 'Alarm';
    else if (!running) phase = 'Waiting';
    else if (coolingActive) phase = 'Cooling';
    else if (
        actualTemperature !== null
        && targetTemperature !== null
        && Math.abs(actualTemperature - targetTemperature) <= 1.0
    ) phase = 'Holding';
    else if (heatingActive) phase = 'Heating';
    else phase = 'Running';

    return {
        actualTemperature,
        targetTemperature,
        heatingPercent,
        coolingPercent,
        running,
        automatic,
        heatingActive,
        coolingActive,
        out1Active,
        out2Active,
        atRunning,
        sensorFault,
        activeAlarms,
        activeEvents,
        alarmActive,
        phase,
        pattern: typeof reading?.pattern_current === 'number' ? reading.pattern_current : null,
        step: typeof reading?.step_current === 'number' ? reading.step_current : null,
        processTime: typeof reading?.process_time === 'number' ? reading.process_time : null,
        remainingTime: typeof reading?.rest_time === 'number' ? reading.rest_time : null,
        timestamp: reading?.created_at ?? reading?.timestamp ?? null,
    };
}

export function formatControllerTime(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return '--:--';
    const text = String(Math.max(0, Math.trunc(value))).padStart(4, '0');
    return `${text.slice(0, -2) || '0'}:${text.slice(-2)}`;
}

export function buildRetortEvents(readings: any[], limit = 12): RetortEvent[] {
    const events: RetortEvent[] = [];
    let previous: RetortTelemetry | null = null;

    readings.forEach((reading, index) => {
        const current = buildRetortTelemetry(reading, true);
        const timestamp = current.timestamp;
        const push = (label: string, tone: RetortEvent['tone']) => {
            events.push({
                id: `${timestamp ?? index}-${events.length}-${label}`,
                timestamp,
                label,
                tone,
            });
        };

        if (previous) {
            if (current.running !== previous.running) {
                push(current.running ? 'Controller RUN' : 'Controller STOP', current.running ? 'success' : 'neutral');
            }
            if (current.heatingActive !== previous.heatingActive) {
                push(`Heating output ${current.heatingActive ? 'ON' : 'OFF'}`, current.heatingActive ? 'warning' : 'neutral');
            }
            if (current.coolingActive !== previous.coolingActive) {
                push(`Cooling output ${current.coolingActive ? 'ON' : 'OFF'}`, current.coolingActive ? 'info' : 'neutral');
            }
            if (current.step !== previous.step && current.step !== null) {
                push(`Step berubah ke ${current.step}`, 'info');
            }

            const previousAlarms = new Set(previous.activeAlarms);
            current.activeAlarms
                .filter((alarm) => !previousAlarms.has(alarm))
                .forEach((alarm) => push(`${alarm} aktif`, 'danger'));

            if (current.sensorFault !== previous.sensorFault) {
                push(current.sensorFault ?? 'Sensor kembali normal', current.sensorFault ? 'danger' : 'success');
            }

            if (previous.alarmActive && !current.alarmActive) {
                push('Alarm kembali normal', 'success');
            }
        }

        previous = current;
    });

    return events.slice(-limit).reverse();
}

export interface RetortStepSegment {
    stepIndex: number;
    stepName: string;
    category: 'CUT' | 'HOLD' | 'COOL' | 'STEP';
    startIndex: number;
    endIndex: number;
    startMinute: number;
    endMinute: number;
    durationMinutes: number;
    avgTemperature: number;
    maxTemperature: number;
    f0Value: number;
    isHolding: boolean;
}

export interface F0Options {
    tRef?: number;
    z?: number;
    threshold?: number;
    maxGapSeconds?: number;
}

/**
 * Perhitungan F0 sesuai docs/F0_CALCULATION_FORMULA.md (Trapezoidal Rule berbasis timestamp aktual).
 * - Menolak sensor fault (31000 / 30000 / -30000) -> L = 0
 * - Sort kronologis ascending; n < 2 -> 0.00
 * - Skip interval dt <= 0 atau dt > maxGapSeconds (120s)
 */
export function calculateF0FromLogs(logs: any[], options: F0Options = {}): number {
    if (!Array.isArray(logs) || logs.length < 2) return 0;

    const tRef = options.tRef ?? 121.1;
    const z = options.z ?? 10.0;
    const threshold = options.threshold ?? 100.0;
    const maxGapSeconds = options.maxGapSeconds ?? 120.0;

    const points: Array<{ ts: number; L: number }> = [];
    let fallbackSeq = 0;

    for (const log of logs) {
        if (!log || typeof log !== 'object') continue;
        const rawPv = Number(log.pv ?? log.actual ?? 0);
        const rawInt = Math.round(rawPv);
        const isFault = rawInt === 31000 || rawInt === 30000 || rawInt === -30000;

        let temp: number | null = null;
        if (!isFault && Number.isFinite(rawPv)) {
            const dp = Math.max(0, Math.min(3, Math.trunc(Number(log.decimal_point ?? 0) || 0)));
            let pv = dp > 0 ? rawPv / Math.pow(10, dp) : rawPv;
            if (pv > 300) pv /= 10;
            if (Number.isFinite(pv) && pv > -250 && pv < 500) {
                temp = pv;
            }
        }

        const tsRaw = log.created_at ?? log.recorded_at ?? log.timestamp ?? null;
        let tsSec = NaN;
        if (tsRaw !== null && tsRaw !== '') {
            const ms = new Date(typeof tsRaw === 'string' ? tsRaw.replace(' ', 'T') : tsRaw).getTime();
            if (Number.isFinite(ms)) tsSec = ms / 1000;
        }
        if (!Number.isFinite(tsSec)) {
            tsSec = fallbackSeq;
        }
        fallbackSeq++;

        const L = temp !== null && temp >= threshold ? Math.pow(10, (temp - tRef) / z) : 0;
        points.push({ ts: tsSec, L });
    }

    if (points.length < 2) return 0;
    points.sort((a, b) => a.ts - b.ts);

    let f0 = 0;
    for (let i = 1; i < points.length; i++) {
        const dtSec = points[i].ts - points[i - 1].ts;
        if (dtSec <= 0 || dtSec > maxGapSeconds) continue;
        f0 += ((points[i - 1].L + points[i].L) / 2) * (dtSec / 60);
    }

    return Math.round(f0 * 100) / 100;
}

/**
 * Backward-compatible Trapezoidal F0 for uniform-interval temperature arrays.
 */
export function calculateF0(temperatures: number[], intervalSeconds: number = 1, options: F0Options = {}): number {
    if (!Array.isArray(temperatures) || temperatures.length < 2) return 0;
    const tRef = options.tRef ?? 121.1;
    const z = options.z ?? 10.0;
    const threshold = options.threshold ?? 100.0;
    const dtMinutes = intervalSeconds / 60;
    if (dtMinutes <= 0) return 0;

    const lethality = (t: number) => {
        if (!Number.isFinite(t) || t === 31000 || t === 30000 || t === -30000 || t >= 500) return 0;
        return t >= threshold ? Math.pow(10, (t - tRef) / z) : 0;
    };

    let f0 = 0;
    for (let i = 1; i < temperatures.length; i++) {
        f0 += ((lethality(temperatures[i - 1]) + lethality(temperatures[i])) / 2) * dtMinutes;
    }
    return Math.round(f0 * 100) / 100;
}

/**
 * Groups readings into thermal step segments based on step transitions and temperature behavior
 */
export function segmentThermalSteps(readings: any[]): RetortStepSegment[] {
    if (!readings || readings.length === 0) return [];

    const segments: RetortStepSegment[] = [];
    let currentStep = readings[0].step_current ?? 0;
    let segStartIndex = 0;

    for (let i = 0; i < readings.length; i++) {
        const itemStep = readings[i].step_current ?? 0;
        const isLast = i === readings.length - 1;

        if (itemStep !== currentStep || isLast) {
            const segEndIndex = isLast ? i : i - 1;
            const slice = readings.slice(segStartIndex, segEndIndex + 1);

            const temps = slice
                .map(r => toEngineeringValue(r.pv, r.decimal_point ?? 0))
                .filter((t): t is number => t !== null);

            const maxTemp = temps.length > 0 ? Math.max(...temps) : 0;
            const avgTemp = temps.length > 0 ? temps.reduce((a, b) => a + b, 0) / temps.length : 0;
            const f0Val = calculateF0FromLogs(slice);

            let category: 'CUT' | 'HOLD' | 'COOL' | 'STEP' = 'STEP';
            let stepName = `Step ${currentStep}`;

            // Automatic semantic category naming
            if (currentStep === 0) {
                category = 'CUT';
                stepName = 'CUT (Come-Up Time)';
            } else if (avgTemp >= 115 || currentStep === 1) {
                category = 'HOLD';
                stepName = 'Holding Time';
            } else if (currentStep === 2) {
                category = 'COOL';
                stepName = 'Cooling Time in Retort';
            } else {
                category = 'STEP';
                stepName = `Step ${currentStep}`;
            }

            const startMin = Math.round((segStartIndex / 60) * 10) / 10;
            const endMin = Math.round(((segEndIndex + 1) / 60) * 10) / 10;
            const durationMin = Math.max(0.1, Math.round((endMin - startMin) * 10) / 10);

            segments.push({
                stepIndex: currentStep,
                stepName,
                category,
                startIndex: segStartIndex,
                endIndex: segEndIndex,
                startMinute: startMin,
                endMinute: endMin,
                durationMinutes: durationMin,
                avgTemperature: Math.round(avgTemp * 10) / 10,
                maxTemperature: Math.round(maxTemp * 10) / 10,
                f0Value: f0Val,
                isHolding: category === 'HOLD',
            });

            currentStep = itemStep;
            segStartIndex = i;
        }
    }

    return segments;
}
