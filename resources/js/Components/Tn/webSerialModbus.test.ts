import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_BAUD,
    connectAndEnsureMaxBaud,
    crc16Modbus,
    decodeTnAlarmBits,
    ensurePortOpen,
    selectMatchingUsbPorts,
    startBrowserLogging,
} from './webSerialModbus';

function buildFrame(body: number[]): Uint8Array {
    const payload = new Uint8Array(body);
    const [lo, hi] = crc16Modbus(payload);
    const frame = new Uint8Array(payload.length + 2);
    frame.set(payload, 0);
    frame[frame.length - 2] = lo;
    frame[frame.length - 1] = hi;
    return frame;
}

function buildInputResp(slave: number, regs: number[]): Uint8Array {
    const body = [slave & 0xff, 0x04, regs.length * 2];
    for (const r of regs) {
        body.push((r >> 8) & 0xff, r & 0xff);
    }
    return buildFrame(body);
}

function createMockSerialPort(onRequest: (req: Uint8Array, openBaud: number) => Uint8Array | null) {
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
                            pendingResponse = onRequest(frame, openedConfig?.baudRate ?? 0);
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

describe('webSerialModbus default 9600 bps, 10 Hz read & record-only 1 Hz log', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('opens USB serial port at default 9600 bps 8-N-2', async () => {
        expect(DEFAULT_BAUD).toBe(9600);
        const port = createMockSerialPort(() => new Uint8Array());
        await ensurePortOpen(port);
        expect(port.getOpenedConfig()).toMatchObject({
            baudRate: 9600,
            dataBits: 8,
            stopBits: 2,
            parity: 'none',
        });
    });

    it('connects directly at default 9600 bps without modifying device communication registers', async () => {
        const writes: Array<{ addr: number; val: number }> = [];
        const port = createMockSerialPort((req, openBaud) => {
            if (openBaud !== 9600) return null;
            const fc = req[1];
            if (fc === 0x06) {
                writes.push({ addr: (req[2] << 8) | req[3], val: (req[4] << 8) | req[5] });
                return req;
            }
            if (fc === 0x04) {
                return buildInputResp(req[0], [318, 1]);
            }
            return null;
        });

        const res = await connectAndEnsureMaxBaud(port, [3]);
        expect(res).toMatchObject({
            slave: 3,
            pv: 31.8,
            dp: 1,
            baudRate: 9600,
            upgraded: false,
        });
        expect(writes).toHaveLength(0);
    });

    it('reads live when standby (heating_mv = 0) without posting unrecorded data to VPS', async () => {
        const port = createMockSerialPort((req) => {
            const slave = req[0];
            const count = (req[4] << 8) | req[5];
            const regs = new Array(count).fill(0);
            regs[0] = 318; // 31.8 °C
            regs[1] = 1;
            regs[3] = 1210;
            regs[4] = 0; // heating_mv = 0 (STANDBY / tidak terecord)
            regs[7] = 1 << 8; // STOP
            return buildInputResp(slave, regs);
        });

        const postedBodies: any[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
            postedBodies.push(JSON.parse(String(init?.body ?? '{}')));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });

        let readCount = 0;
        const stop = startBrowserLogging({
            postUrl: '/tn/1/ingest-reading',
            getConnection: () => ({ port, slave: 1 }),
            readIntervalMs: 40,
            logIntervalMs: 120,
            onlyLogWhenRecording: true,
            onRead: () => {
                readCount++;
            },
        });

        await new Promise((r) => setTimeout(r, 320));
        stop();
        await new Promise((r) => setTimeout(r, 30));

        expect(readCount).toBeGreaterThanOrEqual(2);
        expect(postedBodies).toHaveLength(0);
    });

    it('reads at high speed (~10 Hz) and logs only the latest reading per log interval while recording', async () => {
        let pvCounter = 1000;
        const port = createMockSerialPort((req) => {
            const slave = req[0];
            const count = (req[4] << 8) | req[5];
            pvCounter += 1;
            const regs = new Array(count).fill(0);
            regs[0] = pvCounter;
            regs[1] = 1;
            regs[3] = 1210;
            regs[4] = 500; // heating_mv > 0 (RECORDING)
            regs[7] = 1 << 4; // OUT1 ON, RUN
            if (count >= 24) {
                regs[19] = 2;
                regs[20] = 3;
                regs[21] = 120;
                regs[23] = 345;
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
            readIntervalMs: 40,
            logIntervalMs: 220,
            fullEveryNTicks: 10,
            onlyLogWhenRecording: true,
            onRead: ({ sample }) => {
                readCount++;
                lastSeenPv = sample.pv;
            },
        });

        await new Promise((r) => setTimeout(r, 420));
        stop();
        await new Promise((r) => setTimeout(r, 30));

        expect(readCount).toBeGreaterThanOrEqual(4);
        expect(postedBodies.length).toBeGreaterThanOrEqual(2);
        expect(postedBodies.length).toBeLessThan(readCount);

        expect(postedBodies[1].pv).toBeGreaterThan(postedBodies[0].pv);
        expect(postedBodies[1].pv).toBeLessThanOrEqual(lastSeenPv);
        expect(postedBodies[1].pattern_current).toBe(2);
        expect(postedBodies[1].step_current).toBe(3);
        expect(postedBodies[1].rest_time).toBe(345);
    });

    it('matches only the same USB adapter (VID/PID) when auto-reconnecting after disconnect', () => {
        const otherUsb = { getInfo: () => ({ usbVendorId: 0x0403, usbProductId: 0x6001 }) };
        const sameUsbA = { getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 }) };
        const sameUsbB = { getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 }) };

        const matched = selectMatchingUsbPorts([otherUsb, sameUsbA, sameUsbB], {
            usbVendorId: 0x1a86,
            usbProductId: 0x7523,
            portIndex: 2,
        });

        expect(matched).toHaveLength(2);
        expect(matched[0]).toBe(sameUsbB);
        expect(matched[1]).toBe(sameUsbA);
        expect(matched).not.toContain(otherUsb);
    });

    it('triggers onLost when bumped USB port fails with transport errors', async () => {
        const deadPort: any = {
            readable: null,
            writable: null,
            async open() {
                throw new Error('NetworkError: The device has been lost.');
            },
            async close() {},
            async setSignals() {},
        };

        let lostReason: string | null = null;
        const stop = startBrowserLogging({
            postUrl: '/tn/1/ingest-reading',
            getConnection: () => ({ port: deadPort, slave: 1 }),
            readIntervalMs: 20,
            logIntervalMs: 200,
            onLost: (reason) => {
                lostReason = reason;
            },
        });

        await new Promise((r) => setTimeout(r, 150));
        stop();

        expect(lostReason).toContain('device has been lost');
    });

    it('decodes AL1..AL6 from both 301008 bits 10..15 and 301012 bits 0..5 per datasheet', () => {
        // 301008 bit 10 = AL1, bit 12 = AL3; 301012 bit 5 = AL6
        const combined = decodeTnAlarmBits((1 << 10) | (1 << 12), 1 << 5);
        expect(combined & (1 << 0)).toBeTruthy(); // AL1
        expect(combined & (1 << 1)).toBeFalsy();  // AL2
        expect(combined & (1 << 2)).toBeTruthy(); // AL3
        expect(combined & (1 << 5)).toBeTruthy(); // AL6
    });
});
