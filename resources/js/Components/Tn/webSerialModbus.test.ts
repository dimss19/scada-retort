import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_BAUD,
    crc16Modbus,
    ensurePortOpen,
    startBrowserLogging,
} from './webSerialModbus';

function buildInputResp(slave: number, regs: number[]): Uint8Array {
    const body = [slave & 0xff, 0x04, regs.length * 2];
    for (const r of regs) {
        body.push((r >> 8) & 0xff, r & 0xff);
    }
    const payload = new Uint8Array(body);
    const [lo, hi] = crc16Modbus(payload);
    const frame = new Uint8Array(payload.length + 2);
    frame.set(payload, 0);
    frame[frame.length - 2] = lo;
    frame[frame.length - 1] = hi;
    return frame;
}

function createMockSerialPort(onRequest: (req: Uint8Array) => Uint8Array) {
    let openedConfig: any = null;
    let pendingResponse: Uint8Array | null = null;
    let isOpen = false;

    const port: any = {
        get readable() {
            if (!isOpen) return null;
            return {
                getReader() {
                    let readOnce = false;
                    return {
                        async read() {
                            if (!readOnce && pendingResponse) {
                                readOnce = true;
                                const data = pendingResponse;
                                pendingResponse = null;
                                return { value: data, done: false };
                            }
                            return new Promise(() => undefined);
                        },
                        async cancel() {},
                        releaseLock() {},
                    };
                },
            };
        },
        get writable() {
            if (!isOpen) return null;
            return {
                getWriter() {
                    return {
                        async write(frame: Uint8Array) {
                            pendingResponse = onRequest(frame);
                        },
                        releaseLock() {},
                    };
                },
            };
        },
        async open(cfg: any) {
            openedConfig = cfg;
            isOpen = true;
        },
        async close() {
            isOpen = false;
        },
        async setSignals() {},
        getOpenedConfig: () => openedConfig,
    };

    return port;
}

describe('webSerialModbus 115200 bps & 20 Hz read / 1 Hz latest log', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('opens USB serial port at maximum 115200 bps 8-N-2 by default', async () => {
        expect(DEFAULT_BAUD).toBe(115200);
        const port = createMockSerialPort(() => new Uint8Array());
        await ensurePortOpen(port);
        expect(port.getOpenedConfig()).toMatchObject({
            baudRate: 115200,
            dataBits: 8,
            stopBits: 2,
            parity: 'none',
        });
    });

    it('reads at high speed (~20 Hz) and logs only the latest reading per log interval', async () => {
        let pvCounter = 1000; // 100.0 °C (dp=1)
        const port = createMockSerialPort((req) => {
            const slave = req[0];
            const count = (req[4] << 8) | req[5];
            pvCounter += 1;
            const regs = new Array(count).fill(0);
            regs[0] = pvCounter; // PV
            regs[1] = 1; // decimal_point = 1
            regs[3] = 1210; // SV = 121.0
            regs[4] = 500; // heating_mv = 50.0%
            regs[7] = 1 << 4; // OUT1 ON, RUN
            if (count >= 24) {
                regs[19] = 2; // pattern_current
                regs[20] = 3; // step_current
                regs[21] = 120; // process_time
                regs[23] = 345; // rest_time
            }
            return buildInputResp(slave, regs);
        });

        const postedBodies: any[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
            postedBodies.push(JSON.parse(String(init?.body ?? '{}')));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });

        let readCount = 0;
        let lastSeenPv = 0;

        const stop = startBrowserLogging({
            postUrl: '/tn/1/ingest-reading',
            getConnection: () => ({ port, slave: 1 }),
            readIntervalMs: 25,
            logIntervalMs: 180,
            fullEveryNTicks: 20,
            onRead: ({ sample }) => {
                readCount++;
                lastSeenPv = sample.pv;
            },
        });

        // Wait ~260ms so multiple fast reads happen, plus initial + 1 periodic log
        await new Promise((r) => setTimeout(r, 260));
        stop();
        await new Promise((r) => setTimeout(r, 30));

        // Multiple reads occurred, but only ~2 logs (first immediate + 1 interval)
        expect(readCount).toBeGreaterThanOrEqual(4);
        expect(postedBodies.length).toBeGreaterThanOrEqual(2);
        expect(postedBodies.length).toBeLessThan(readCount);

        // Second logged payload must contain a fresher PV than the first and preserve full metadata
        expect(postedBodies[1].pv).toBeGreaterThan(postedBodies[0].pv);
        expect(postedBodies[1].pv).toBeLessThanOrEqual(lastSeenPv);
        expect(postedBodies[1].pattern_current).toBe(2);
        expect(postedBodies[1].step_current).toBe(3);
        expect(postedBodies[1].rest_time).toBe(345);
    });
});
