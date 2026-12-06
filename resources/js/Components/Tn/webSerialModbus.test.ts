import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_BAUD,
    LEGACY_DEFAULT_BAUD,
    REG_COMM_BAUDRATE,
    REG_COMM_RWT,
    TN_BAUD_CODE_115200,
    TN_RWT_FAST_MS,
    connectAndEnsureMaxBaud,
    crc16Modbus,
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

describe('webSerialModbus 115200 bps, auto-upgrade & 20 Hz read / 1 Hz latest log', () => {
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

    it('connects directly when TN Autonics is already at 115200 bps without writing comm registers', async () => {
        const writes: Array<{ addr: number; val: number }> = [];
        const port = createMockSerialPort((req, openBaud) => {
            if (openBaud !== 115200) return null;
            const fc = req[1];
            if (fc === 0x06) {
                writes.push({ addr: (req[2] << 8) | req[3], val: (req[4] << 8) | req[5] });
                return req;
            }
            if (fc === 0x04) {
                return buildInputResp(req[0], [1210, 1]);
            }
            return null;
        });

        const res = await connectAndEnsureMaxBaud(port, [1], undefined, { applyDelayMs: 5 });
        expect(res).toMatchObject({
            slave: 1,
            pv: 121.0,
            dp: 1,
            baudRate: 115200,
            upgraded: false,
        });
        expect(writes).toHaveLength(0);
    });

    it('detects default 9600 bps, auto-upgrades TN Autonics to 115200 bps + 5 ms RSw.t, and reconnects at 115200 bps', async () => {
        let deviceBaud = LEGACY_DEFAULT_BAUD;
        const writes: Array<{ addr: number; val: number; baud: number }> = [];

        const port = createMockSerialPort((req, openBaud) => {
            if (openBaud !== deviceBaud) return null;
            const fc = req[1];
            const slave = req[0];
            if (fc === 0x04) {
                return buildInputResp(slave, [285, 1]);
            }
            if (fc === 0x06) {
                const addr = (req[2] << 8) | req[3];
                const val = (req[4] << 8) | req[5];
                writes.push({ addr, val, baud: openBaud });
                if (addr === REG_COMM_BAUDRATE && val === TN_BAUD_CODE_115200) {
                    deviceBaud = DEFAULT_BAUD;
                }
                return req;
            }
            return null;
        });

        const res = await connectAndEnsureMaxBaud(port, [3], undefined, { applyDelayMs: 5 });
        expect(res).toMatchObject({
            slave: 3,
            pv: 28.5,
            dp: 1,
            baudRate: 115200,
            upgraded: true,
        });
        expect(writes).toEqual([
            { addr: REG_COMM_RWT, val: TN_RWT_FAST_MS, baud: 9600 },
            { addr: REG_COMM_BAUDRATE, val: TN_BAUD_CODE_115200, baud: 9600 },
        ]);
        expect(port.getOpenedConfig().baudRate).toBe(115200);
    });

    it('falls back safely to 9600 bps when TN Autonics rejects comm write (Communication Write DIS.A)', async () => {
        const port = createMockSerialPort((req, openBaud) => {
            if (openBaud !== 9600) return null;
            const fc = req[1];
            const slave = req[0];
            if (fc === 0x04) {
                return buildInputResp(slave, [300, 1]);
            }
            if (fc === 0x06) {
                // Exception 0x04 (SLAVE DEVICE FAILURE per 14_Communication.md)
                return buildFrame([slave, 0x86, 0x04]);
            }
            return null;
        });

        const res = await connectAndEnsureMaxBaud(port, [1], undefined, { applyDelayMs: 5 });
        expect(res).toMatchObject({
            slave: 1,
            pv: 30.0,
            dp: 1,
            baudRate: 9600,
            upgraded: false,
        });
        expect(res.warning).toContain('Communication Write');
        expect(port.getOpenedConfig().baudRate).toBe(9600);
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

        await new Promise((r) => setTimeout(r, 260));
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
        expect(matched[0]).toBe(sameUsbB); // prioritizes previous index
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
});
