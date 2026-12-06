/**
 * Web Serial Modbus RTU — koneksi langsung Chrome -> USB RS485 tanpa install apapun.
 *
 * Syarat: Chrome / Edge desktop, HTTPS atau localhost (web VPS https OK).
 * Cara kerja: navigator.serial.requestPort() menampilkan picker USB bawaan
 * Chrome, lalu frame Modbus RTU (9600 8-N-2) dikirim langsung dari browser.
 *
 * Mendukung operasi yg dipakai SCADA ini:
 *  - test connection : FC04 read input register 1000 (PV)
 *  - read input/holding, write single register/coil
 *  - togglePin OUT1/OUT2/AL1..AL6 (mirror scripts/modbus_bridge.py)
 *  - run/stop via coil 0 (0 = RUN, 1 = STOP, mirror TnMonitorController)
 */

export interface SerialSettings {
    baudRate?: number;
    parity?: 'none' | 'even' | 'odd';
}

export const DEFAULT_BAUD = 9600;
/** Baudrate cadangan TN Autonics (14_Communication.md) jika unit tidak di default 9600 bps. */
const FALLBACK_SCAN_BAUDRATES = [115200, 38400, 57600, 19200];
/** Jeda antar-frame Modbus RTU half-duplex: 4 ms di >=38400 bps, 25 ms di <=19200 bps (stabil 10 Hz @ 9600 bps). */
const INTER_FRAME_DELAY_FAST_MS = 4;
const INTER_FRAME_DELAY_SLOW_MS = 25;
/** Jeda stabilisasi driver USB-Serial (CH340/FTDI di Windows) saat close->open dan setelah open+DTR/RTS. */
const PORT_CLOSE_SETTLE_MS = 150;
const PORT_OPEN_SETTLE_MS = 100;
/** Port yg baru dibuka / habis error perlu flush buffer OS sekali saja, bukan tiap tick 50 ms. */
const portsNeedingFlush = new WeakSet<object>();
/** Mencatat baudrate aktif per handle port agar perpindahan 115200 <-> 9600 akurat. */
const portBaudRates = new WeakMap<object, number>();

export function isWebSerialSupported(): boolean {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
}

// ---------- CRC16 Modbus ----------
export function crc16Modbus(bytes: Uint8Array): [number, number] {
    let crc = 0xffff;
    for (let i = 0; i < bytes.length; i++) {
        crc ^= bytes[i];
        for (let j = 0; j < 8; j++) {
            if (crc & 0x0001) crc = (crc >> 1) ^ 0xa001;
            else crc >>= 1;
        }
    }
    return [crc & 0xff, (crc >> 8) & 0xff]; // lo, hi
}

function frameWithCrc(body: number[]): Uint8Array {
    const b = new Uint8Array(body);
    const [lo, hi] = crc16Modbus(b);
    const out = new Uint8Array(b.length + 2);
    out.set(b, 0);
    out[out.length - 2] = lo;
    out[out.length - 1] = hi;
    return out;
}

function checkCrc(frame: Uint8Array): boolean {
    if (frame.length < 3) return false;
    const body = frame.slice(0, frame.length - 2);
    const [lo, hi] = crc16Modbus(body);
    return frame[frame.length - 2] === lo && frame[frame.length - 1] === hi;
}

export function buildReadInputFrame(slave: number, addr: number, count: number): Uint8Array {
    return frameWithCrc([slave & 0xff, 0x04, (addr >> 8) & 0xff, addr & 0xff, (count >> 8) & 0xff, count & 0xff]);
}

export function buildWriteSingleRegisterFrame(slave: number, addr: number, value: number): Uint8Array {
    return frameWithCrc([slave & 0xff, 0x06, (addr >> 8) & 0xff, addr & 0xff, (value >> 8) & 0xff, value & 0xff]);
}

export function buildWriteSingleCoilFrame(slave: number, addr: number, on: boolean): Uint8Array {
    return frameWithCrc([slave & 0xff, 0x05, (addr >> 8) & 0xff, addr & 0xff, on ? 0xff : 0x00, 0x00]);
}

export function buildReadHoldingFrame(slave: number, addr: number, count: number): Uint8Array {
    return frameWithCrc([slave & 0xff, 0x03, (addr >> 8) & 0xff, addr & 0xff, (count >> 8) & 0xff, count & 0xff]);
}

export function buildWriteMultipleFrame(slave: number, addr: number, values: number[]): Uint8Array {
    if (values.length < 1 || values.length > 123) throw new Error('FC16: jumlah register 1-123.');
    const body: number[] = [slave & 0xff, 0x10, (addr >> 8) & 0xff, addr & 0xff,
        (values.length >> 8) & 0xff, values.length & 0xff, values.length * 2];
    for (const v of values) {
        const u16 = ((Math.round(v) % 65536) + 65536) % 65536;
        body.push((u16 >> 8) & 0xff, u16 & 0xff);
    }
    return frameWithCrc(body);
}

// ---------- Serial low-level ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function describeSerialPort(port: any, index: number): string {
    try {
        const info = port.getInfo?.() ?? {};
        const parts: string[] = [];
        if (info.usbVendorId !== undefined) parts.push(`VID:${info.usbVendorId.toString(16).padStart(4, '0')}`);
        if (info.usbProductId !== undefined) parts.push(`PID:${info.usbProductId.toString(16).padStart(4, '0')}`);
        // CH340 yg umum: VID 1a86. Tampilkan hint ramah.
        let hint = '';
        if (info.usbVendorId === 0x1a86) hint = ' (CH340 RS485?)';
        else if (info.usbVendorId === 0x0403) hint = ' (FTDI RS485?)';
        else if (info.usbVendorId === 0x10c4) hint = ' (CP210x RS485?)';
        return parts.length > 0 ? `USB ${index + 1} [${parts.join(' ')}]${hint}` : `USB ${index + 1}${hint}`;
    } catch {
        return `USB ${index + 1}`;
    }
}

export interface PortUsbIdentity {
    usbVendorId?: number;
    usbProductId?: number;
    portIndex?: number;
}

export function getPortUsbIds(port: any): { usbVendorId?: number; usbProductId?: number } {
    try {
        const info = port?.getInfo?.() ?? {};
        return {
            ...(info.usbVendorId !== undefined ? { usbVendorId: info.usbVendorId } : {}),
            ...(info.usbProductId !== undefined ? { usbProductId: info.usbProductId } : {}),
        };
    } catch {
        return {};
    }
}

/**
 * Saring & urutkan daftar granted ports agar HANYA menyambung ulang ke USB yang sama:
 *  - Jika usbVendorId & usbProductId diketahui, hanya ambil port dengan VID/PID identik
 *    (utamakan portIndex yang sama jika ada beberapa adapter identik).
 *  - Jika adapter tidak melaporkan VID/PID, fallback ke portIndex yang sama.
 */
export function selectMatchingUsbPorts(ports: any[], target: PortUsbIdentity): any[] {
    if (!ports.length) return [];
    const hasVidPid = target.usbVendorId !== undefined && target.usbProductId !== undefined;
    if (hasVidPid) {
        const matching = ports
            .map((port, idx) => ({ port, idx, ids: getPortUsbIds(port) }))
            .filter(
                ({ ids }) =>
                    ids.usbVendorId === target.usbVendorId &&
                    ids.usbProductId === target.usbProductId,
            );
        if (target.portIndex !== undefined) {
            matching.sort((a, b) => {
                if (a.idx === target.portIndex) return -1;
                if (b.idx === target.portIndex) return 1;
                return a.idx - b.idx;
            });
        }
        return matching.map((m) => m.port);
    }
    if (target.portIndex !== undefined && ports[target.portIndex]) {
        return [ports[target.portIndex]];
    }
    return ports;
}

export async function getGrantedPorts(): Promise<any[]> {
    if (!isWebSerialSupported()) return [];
    try {
        return await (navigator as any).serial.getPorts();
    } catch {
        return [];
    }
}

/** Wajib dipanggil dari klik user — membuka picker USB bawaan Chrome. */
export async function requestSerialPort(): Promise<any | null> {
    if (!isWebSerialSupported()) throw new Error('Browser tidak mendukung Web Serial. Pakai Chrome/Edge desktop.');
    try {
        return await (navigator as any).serial.requestPort();
    } catch (e: any) {
        if (e?.name === 'NotFoundError') return null; // user cancel picker
        throw e;
    }
}

export function getPortBaudRate(port: any): number {
    return (port && typeof port === 'object' ? portBaudRates.get(port) : undefined) ?? DEFAULT_BAUD;
}

export async function ensurePortOpen(port: any, baudRate?: number, force = false): Promise<void> {
    const currentBaud = port && typeof port === 'object' ? portBaudRates.get(port) : undefined;
    const targetBaud = baudRate ?? currentBaud ?? DEFAULT_BAUD;
    const baudChanged = currentBaud !== undefined && currentBaud !== targetBaud;

    if (force || baudChanged) {
        const wasOpen = Boolean(port.readable || port.writable);
        try {
            await port.close();
        } catch {
            // abaikan
        }
        if (port && typeof port === 'object') portBaudRates.delete(port);
        // Driver CH340/FTDI Windows butuh jeda singkat setelah close() sebelum open() ulang
        if (wasOpen) await sleep(PORT_CLOSE_SETTLE_MS);
    } else if (port.readable && port.writable) {
        if (port && typeof port === 'object' && currentBaud === undefined) {
            portBaudRates.set(port, targetBaud);
        }
        return; // sudah terbuka di baudrate yg sama
    }
    try {
        await port.open({ baudRate: targetBaud, dataBits: 8, stopBits: 2, parity: 'none', flowControl: 'none' });
    } catch (e: any) {
        // Sudah terbuka di tab ini
        if (e?.name === 'InvalidStateError') {
            if (port && typeof port === 'object') portBaudRates.set(port, targetBaud);
            return;
        }
        throw e;
    }
    if (port && typeof port === 'object') {
        portBaudRates.set(port, targetBaud);
    }
    // Banyak converter RS485 murah (CH340) butuh DTR/RTS aktif agar bisa TX.
    try {
        await port.setSignals?.({ dataTerminalReady: true, requestToSend: true });
    } catch {
        // abaikan — tidak semua adapter mendukung
    }
    // Beri waktu transceiver RS-485 & UART settle setelah open/setSignals
    await sleep(PORT_OPEN_SETTLE_MS);
    if (port && typeof port === 'object') {
        portsNeedingFlush.add(port);
    }
}

export async function closeSerialPort(port: any): Promise<void> {
    try {
        await port.close();
    } catch {
        // abaikan
    }
    if (port && typeof port === 'object') {
        portBaudRates.delete(port);
    }
}

async function writeFrame(port: any, frame: Uint8Array): Promise<void> {
    const writer = port.writable.getWriter();
    try {
        await writer.write(frame);
    } finally {
        writer.releaseLock();
    }
}

/** Baca sampai `expectedLen` byte atau timeout. Melempar Error saat timeout. */
async function readExact(port: any, expectedLen: number, timeoutMs: number): Promise<Uint8Array> {
    const reader = port.readable.getReader();
    const chunks: Uint8Array[] = [];
    let got = 0;
    const deadline = Date.now() + timeoutMs;
    try {
        while (got < expectedLen) {
            const remain = Math.max(0, deadline - Date.now());
            if (remain <= 0) break;
            let timer: any;
            const timeoutP = new Promise<any>((resolve) => {
                timer = setTimeout(() => resolve({ __timeout: true }), remain);
            });
            let res: any;
            try {
                res = await Promise.race([reader.read(), timeoutP]);
            } finally {
                clearTimeout(timer);
            }
            if (res?.__timeout) break;
            if (res.done || !res.value) break;
            chunks.push(res.value);
            got += res.value.length;
            // Respons exception hanya 5 byte — berhenti lebih awal bila terlihat
            // sebagai exception valid agar tidak menunggu timeout penuh.
            const flat = flatten(chunks);
            if (flat.length >= 5 && (flat[1] & 0x80) === 0x80 && checkCrc(flat.slice(0, 5))) {
                return flat.slice(0, 5);
            }
        }
    } finally {
        // WAJIB cancel dulu sebelum releaseLock: me-resolve read yg masih
        // pending. Tanpa ini, releaseLock melempar saat timeout & lock bocor
        // sehingga SEMUA percobaan berikutnya gagal ("tidak bisa connect").
        try {
            await reader.cancel();
        } catch {
            // abaikan
        }
        try {
            reader.releaseLock();
        } catch {
            // abaikan
        }
    }
    const flat = flatten(chunks);
    if (flat.length < expectedLen) {
        throw new Error(`Timeout baca Modbus (dapat ${flat.length}/${expectedLen} byte). Cek kabel A/B, slave ID & baudrate.`);
    }
    return flat.slice(0, expectedLen);
}

function flatten(chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
        out.set(c, o);
        o += c.length;
    }
    return out;
}

/** Buang byte basi di buffer OS (saat buka port / recovery error) agar frame berikutnya valid. */
async function flushInput(port: any): Promise<void> {
    let reader: any = null;
    try {
        reader = port.readable.getReader();
    } catch {
        return;
    }
    try {
        for (;;) {
            let timer: any;
            const timeoutP = new Promise<any>((resolve) => {
                timer = setTimeout(() => resolve({ __timeout: true }), 25);
            });
            let res: any;
            try {
                res = await Promise.race([reader.read(), timeoutP]);
            } finally {
                clearTimeout(timer);
            }
            if (res?.__timeout || res.done || !res.value) break;
        }
    } finally {
        try {
            await reader.cancel();
        } catch {
            // abaikan
        }
        try {
            reader.releaseLock();
        } catch {
            // abaikan
        }
    }
}

function isTransportError(e: any): boolean {
    const msg = `${e?.name || ''} ${e?.message || e || ''}`.toLowerCase();
    return ['invalidstate', 'networkerror', 'port is closed', 'not open', 'cannot write', 'cannot read', 'device has been lost', 'device lost'].some((k) => msg.includes(k));
}

async function transact(port: any, frame: Uint8Array, expectedLen: number, timeoutMs = 1200): Promise<Uint8Array> {
    // Lewat antrean agar tidak ada 2 frame yg tumpang-tindih di bus RS485.
    return runSerialExclusive(async () => {
        try {
            return await transactOnce(port, frame, expectedLen, timeoutMs);
        } catch (e: any) {
            // Sekali coba ulang dengan buka-ulang paksa untuk error transport
            // (handle basi setelah cabut-colok). Error device (timeout/CRC)
            // TIDAK diulang — itu masalah kabel/slave, bukan port.
            if (!isTransportError(e)) throw e;
            await ensurePortOpen(port, getPortBaudRate(port), true);
            return transactOnce(port, frame, expectedLen, timeoutMs);
        }
    });
}

async function transactOnce(port: any, frame: Uint8Array, expectedLen: number, timeoutMs: number): Promise<Uint8Array> {
    await ensurePortOpen(port);
    // Jeda antar-frame dinamis: 4 ms di >=38400 bps (20 Hz), 30 ms di <=19200 bps (9600 bps stabil)
    const activeBaud = getPortBaudRate(port);
    await sleep(activeBaud >= 38400 ? INTER_FRAME_DELAY_FAST_MS : INTER_FRAME_DELAY_SLOW_MS);
    if (port && typeof port === 'object' && portsNeedingFlush.has(port)) {
        await flushInput(port);
        portsNeedingFlush.delete(port);
    }
    try {
        await writeFrame(port, frame);
        const resp = await readExact(port, expectedLen, timeoutMs);
        if (!checkCrc(resp)) throw new Error('CRC Modbus tidak valid — kemungkinan noise kabel / baudrate salah.');
        return resp;
    } catch (e) {
        if (port && typeof port === 'object') {
            portsNeedingFlush.add(port);
        }
        throw e;
    }
}

/** Konversi register 16-bit unsigned ke INT16 bertanda (04_Input_Register.md). */
export function toInt16(u16: number): number {
    const v = u16 & 0xffff;
    return v >= 0x8000 ? v - 0x10000 : v;
}

export function isSensorFaultRaw(rawInt16: number): boolean {
    return rawInt16 === 31000 || rawInt16 === 30000 || rawInt16 === -30000;
}

export function scalePvByDp(rawInt16: number, dp: number): number | null {
    if (isSensorFaultRaw(rawInt16)) return null;
    const safeDp = Math.max(0, Math.min(3, Math.floor(dp || 0)));
    return rawInt16 / Math.pow(10, safeDp);
}

// ---------- Modbus operations ----------
export async function modbusReadInputRegisters(port: any, slave: number, addr: number, count: number, timeoutMs = 1200): Promise<number[]> {
    const frame = buildReadInputFrame(slave, addr, count);
    const resp = await transact(port, frame, 5 + 2 * count, timeoutMs);
    if (resp[0] !== (slave & 0xff)) throw new Error('Slave ID respons tidak cocok.');
    if (resp[1] === 0x84) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat baca.`);
    if (resp[1] !== 0x04) throw new Error('Fungsi respons Modbus tak terduga.');
    if (resp[2] !== count * 2) throw new Error('Panjang data respons tidak sesuai.');
    const regs: number[] = [];
    for (let i = 0; i < count; i++) regs.push((resp[3 + i * 2] << 8) | resp[4 + i * 2]);
    return regs;
}

export async function modbusWriteSingleRegister(port: any, slave: number, addr: number, value: number, timeoutMs = 1500): Promise<void> {
    const frame = buildWriteSingleRegisterFrame(slave, addr, value);
    const resp = await transact(port, frame, 8, timeoutMs);
    if (resp[0] !== (slave & 0xff)) throw new Error('Slave ID respons FC06 tidak cocok.');
    if (resp[1] === 0x86) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat tulis register.`);
    if (resp[1] !== 0x06) throw new Error('Fungsi respons FC06 tak terduga.');
}

export async function modbusWriteSingleCoil(port: any, slave: number, addr: number, on: boolean, timeoutMs = 1500): Promise<void> {
    const frame = buildWriteSingleCoilFrame(slave, addr, on);
    const resp = await transact(port, frame, 8, timeoutMs);
    if (resp[0] !== (slave & 0xff)) throw new Error('Slave ID respons FC05 tidak cocok.');
    if (resp[1] === 0x85) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat tulis coil.`);
    if (resp[1] !== 0x05) throw new Error('Fungsi respons FC05 tak terduga.');
}

/** FC03: baca holding register (dipakai baca konfigurasi pattern 200/209). */
export async function modbusReadHoldingRegisters(port: any, slave: number, addr: number, count: number, timeoutMs = 1200): Promise<number[]> {
    const frame = buildReadHoldingFrame(slave, addr, count);
    const resp = await transact(port, frame, 5 + 2 * count, timeoutMs);
    if (resp[0] !== (slave & 0xff)) throw new Error('Slave ID respons tidak cocok.');
    if (resp[1] === 0x83) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat baca holding.`);
    if (resp[1] !== 0x03) throw new Error('Fungsi respons Modbus tak terduga.');
    if (resp[2] !== count * 2) throw new Error('Panjang data respons tidak sesuai.');
    const regs: number[] = [];
    for (let i = 0; i < count; i++) regs.push((resp[3 + i * 2] << 8) | resp[4 + i * 2]);
    return regs;
}

/** FC16: tulis banyak register sekaligus (dipakai tulis pattern). Respons echo 8 byte. */
export async function modbusWriteMultipleRegisters(port: any, slave: number, addr: number, values: number[], timeoutMs = 2000): Promise<void> {
    const frame = buildWriteMultipleFrame(slave, addr, values);
    const resp = await transact(port, frame, 8, timeoutMs);
    if (resp[1] === 0x90) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat tulis multi-register.`);
    const echoAddr = (resp[2] << 8) | resp[3];
    const echoCount = (resp[4] << 8) | resp[5];
    if (echoAddr !== (addr & 0xffff) || echoCount !== values.length) {
        throw new Error('Echo FC16 tidak cocok dengan permintaan tulis.');
    }
}

export interface PatternWriteCheck {
    ok: boolean;
    mismatches: Array<{ addr: number; wrote: number; read: number; label: string }>;
}

/**
 * Verifikasi tulis pattern: baca balik 204/200/209 lalu bandingkan.
 * ACK tulis saja tidak cukup — controller bisa mengabaikan tulis
 * (mis. saat RUN) tanpa error. Kembalikan daftar yg tidak cocok.
 */
export async function verifyPatternWrite(
    port: any,
    slave: number,
    payload: { pattern_number: number; config: number[]; steps: number[] },
): Promise<PatternWriteCheck> {
    const mismatches: PatternWriteCheck['mismatches'] = [];
    const readNum = (await modbusReadHoldingRegisters(port, slave, 204, 1))[0];
    if (readNum !== payload.pattern_number) {
        mismatches.push({ addr: 204, wrote: payload.pattern_number, read: readNum ?? -1, label: 'PTN (nomor pattern)' });
    }
    const cfg = await modbusReadHoldingRegisters(port, slave, 200, 9);
    const cfgLabels = ['tUNI', 'PtnS', 'Wt.W', 'Wt.t', 'PTN', 'RPT', 'P.End', 'PID', 'StpN'];
    payload.config.forEach((v, i) => {
        if ((cfg[i] ?? -1) !== v) {
            mismatches.push({ addr: 200 + i, wrote: v, read: cfg[i] ?? -1, label: cfgLabels[i] ?? `CFG${i}` });
        }
    });
    const steps = await modbusReadHoldingRegisters(port, slave, 209, 40);
    payload.steps.forEach((v, i) => {
        if ((steps[i] ?? -1) !== v) {
            const stepNo = Math.floor(i / 2);
            const isSv = i % 2 === 0;
            mismatches.push({
                addr: 209 + i,
                wrote: v,
                read: steps[i] ?? -1,
                label: isSv ? `TS${stepNo} (SV step ${stepNo})` : `TM${stepNo} (waktu step ${stepNo})`,
            });
        }
    });
    return { ok: mismatches.length === 0, mismatches };
}

/** Format nilai TIM MMSS (mis. 300) menjadi "3:00" untuk preview. */
export function formatMmSs(val: number): string {
    const n = Math.max(0, Math.floor(Number(val) || 0));
    const mm = Math.floor(n / 100);
    const ss = Math.min(59, n % 100);
    return `${mm}:${ss.toString().padStart(2, '0')}`;
}

/** Test koneksi: baca PV (301001) + Decimal Point (301002) agar skala sesuai datasheet. */
export async function testModbusConnection(port: any, slave: number, timeoutMs = 1200): Promise<{ pv: number | null; dp: number; raw: number[] }> {
    const raw = await modbusReadInputRegisters(port, slave, 1000, 2, timeoutMs);
    const pvRaw = raw.length > 0 ? toInt16(raw[0]) : 0;
    const dp = raw.length > 1 ? raw[1] : 0;
    return { pv: raw.length > 0 ? scalePvByDp(pvRaw, dp) : null, dp, raw };
}

/** RUN/STOP via coil 0: 0 = RUN, 1 = STOP (mirror TnMonitorController::toggleRunStop). */
export async function setRunStopViaBrowser(port: any, slave: number, run: boolean): Promise<void> {
    await modbusWriteSingleCoil(port, slave, 0, !run);
}

/** Reset alarm via coil 2 (000003): set ON lalu kembalikan ke OFF per 02_Coil_Map.md. */
export async function resetAlarmViaBrowser(port: any, slave: number): Promise<void> {
    await modbusWriteSingleCoil(port, slave, 2, true);
    await sleep(120);
    await modbusWriteSingleCoil(port, slave, 2, false);
}

/**
 * Toggle pin OUT/ALARM — mirror scripts/modbus_bridge.py::toggle_pin.
 * Menyimpan & mengembalikan status RUN/STOP awal agar controller aman.
 */
export async function togglePinViaBrowser(port: any, slave: number, channel: string): Promise<string> {
    const ch = channel.toUpperCase();
    let prevRun = 1;
    try {
        prevRun = (await modbusReadHoldingRegisters(port, slave, 0, 1))[0] ?? 1;
    } catch {
        // default STOP
    }
    await modbusWriteSingleRegister(port, slave, 0, 0);
    try {
        if (ch === 'OUT1' || ch === 'OUT2' || ch === 'PIN18_21' || ch === '18_21' || ch === 'RUN_MV100') {
            const mvReg = ch === 'OUT2' ? 4 : 3;
            await modbusWriteSingleRegister(port, slave, 2, 1); // mode manual
            await modbusWriteSingleRegister(port, slave, mvReg, 1000); // MV 100%
            await sleep(3000);
            await modbusWriteSingleRegister(port, slave, mvReg, 0);
            await modbusWriteSingleRegister(port, slave, 2, 0); // auto
            return 'Pin 18–21 berhasil dihubungkan via Browser Web Serial! MV 100% aktif tanpa jumper fisik.';
        }
        if (ch.startsWith('AL')) {
            const idx = parseInt(ch.replace('AL', ''), 10);
            if (!Number.isFinite(idx) || idx < 1 || idx > 6) throw new Error(`Kanal ${channel} tidak dikenal`);
            const base = 451 + 8 * (idx - 1);
            const almBase = 551 + 5 * (idx - 1);
            let pvRaw = 250;
            try {
                const pvRegs = await modbusReadInputRegisters(port, slave, 1000, 1);
                pvRaw = toInt16(pvRegs[0] ?? 250);
            } catch {
                // fallback
            }
            const threshold = pvRaw - 50;
            await modbusWriteSingleRegister(port, slave, almBase + 1, 0); // AL-A non-latching
            await modbusWriteSingleRegister(port, slave, almBase + 2, 0); // NO
            await modbusWriteSingleRegister(port, slave, base, 0x0005);
            await modbusWriteSingleRegister(port, slave, base + 2, threshold);
            await modbusWriteSingleRegister(port, slave, base + 7, idx);
            await sleep(2000);
            await modbusWriteSingleRegister(port, slave, base, 0);
            return `${ch} (Alarm ${idx}) berhasil di-trigger aktif selama 2 detik.`;
        }
        throw new Error(`Kanal ${channel} tidak dikenal`);
    } finally {
        await modbusWriteSingleRegister(port, slave, 0, prevRun).catch(() => undefined);
    }
}

export interface ConnectScanResult {
    slave: number;
    pv: number | null;
    dp: number;
    baudRate: number;
    upgraded: boolean;
    warning?: string;
}

/**
 * Scanning koneksi TN Autonics pada 1 port USB (default 9600 bps, read-only):
 *  1. Cek langsung di default 9600 bps — jika merespons, langsung hubungkan tanpa mengubah register alat.
 *  2. Jika tidak merespons di 9600 bps, cek baudrate TN lain (115200/38400/57600/19200) secara otomatis.
 */
export async function connectAndEnsureMaxBaud(
    port: any,
    slaves: number[],
    onProgress?: (status: string) => void,
): Promise<ConnectScanResult> {
    let lastErr = '';

    // 1. Coba langsung di default 9600 bps (tanpa close+reopen dobel jika sudah terbuka di 9600)
    onProgress?.('Mencoba koneksi di 9600 bps...');
    await ensurePortOpen(port, DEFAULT_BAUD, false);
    for (const slave of slaves) {
        try {
            const { pv, dp } = await testModbusConnection(port, slave, 1000);
            return { slave, pv, dp, baudRate: DEFAULT_BAUD, upgraded: false };
        } catch (e: any) {
            lastErr = e?.message || String(e);
        }
    }

    // 2. Fallback read-only ke baudrate TN Autonics lain jika alat tidak di 9600 bps
    for (const scanBaud of FALLBACK_SCAN_BAUDRATES) {
        onProgress?.(`Mengecek koneksi di ${scanBaud} bps...`);
        await ensurePortOpen(port, scanBaud, true);
        const scanTimeout = scanBaud <= 19200 ? 1000 : 500;
        for (const slave of slaves) {
            try {
                const { pv, dp } = await testModbusConnection(port, slave, scanTimeout);
                return { slave, pv, dp, baudRate: scanBaud, upgraded: false };
            } catch (e: any) {
                lastErr = e?.message || String(e);
            }
        }
    }

    throw new Error(
        `${lastErr || 'Controller tidak merespons'} (sudah dicoba 9600/115200/38400/57600/19200 bps, slave ${slaves.join('/')}).`,
    );
}

/** Scan daftar port browser: cek 115200 bps dulu, jika masih 9600 bps otomatis ubah ke 115200 bps. */
export async function scanBrowserPorts(
    ports: any[],
    slaves: number[],
    onProgress?: (label: string) => void,
): Promise<{ port: any; index: number; slave: number; pv: number | null; baudRate: number; upgraded: boolean; warning?: string }> {
    let lastErr = '';
    for (let i = 0; i < ports.length; i++) {
        const port = ports[i];
        try {
            const res = await connectAndEnsureMaxBaud(port, slaves, (status) => {
                onProgress?.(`${describeSerialPort(port, i)}: ${status}`);
            });
            return {
                port,
                index: i,
                slave: res.slave,
                pv: res.pv,
                baudRate: res.baudRate,
                upgraded: res.upgraded,
                warning: res.warning,
            };
        } catch (e: any) {
            lastErr = e?.message || String(e);
        }
    }
    throw new Error(lastErr || 'Tidak ada USB yg merespons Modbus. Cek kabel A/B & power controller.');
}

// ---------- Telemetri penuh (mirror PollTnControllers: 27 register @1000) ----------
export interface TnStatusFlags {
    prog_status: boolean;
    wait_status: boolean;
    hba1_active: boolean;
    hba2_active: boolean;
    out1_active: boolean;
    out2_active: boolean;
    at_running: boolean;
    auto_manual: boolean; // true = MANUAL, false = AUTO
    run_status: boolean; // true = STOP, false = RUN
    hold_status: boolean;
}

/** Mirror App\Services\TnRegisterMap::decodeStatusFlag */
export function decodeTnStatusFlag(value: number): TnStatusFlags {
    return {
        prog_status: Boolean(value & (1 << 0)),
        wait_status: Boolean(value & (1 << 1)),
        hba1_active: Boolean(value & (1 << 2)),
        hba2_active: Boolean(value & (1 << 3)),
        out1_active: Boolean(value & (1 << 4)),
        out2_active: Boolean(value & (1 << 5)),
        at_running: Boolean(value & (1 << 6)),
        auto_manual: Boolean(value & (1 << 7)),
        run_status: Boolean(value & (1 << 8)),
        hold_status: Boolean(value & (1 << 9)),
    };
}

export interface TnTelemetry {
    pv: number;
    decimal_point: number;
    sv: number;
    heating_mv: number;
    cooling_mv: number;
    run_status: boolean;
    auto_manual: boolean;
    out1_active: boolean;
    out2_active: boolean;
    at_running: boolean;
    alarm_bits: number;
    event_bits: number;
    ct1_current: number;
    ct2_current: number;
    pattern_current: number;
    step_current: number;
    process_time: number;
    rest_time: number;
}

/**
 * Gabungkan status alarm AL1–AL6 dari Operation Indicator Bit (301008 bit 10..15 = 100027..100032)
 * dan ALARM Status Bit (301012 bit 0..6 = AL1..AL7) sesuai 03_Discrete_Input.md & 04_Input_Register.md.
 */
export function decodeTnAlarmBits(opIndicatorBit: number, alarmStatusReg = 0): number {
    const ledAlarms = ((opIndicatorBit ?? 0) >> 10) & 0x3f;
    const statusAlarms = (alarmStatusReg ?? 0) & 0x7f;
    return ledAlarms | statusAlarms;
}

/** Baca 27 input register sekaligus (sama seperti modbus_bridge read_all). */
export async function readTnTelemetry(port: any, slave: number, timeoutMs = 1200): Promise<TnTelemetry> {
    const data = await modbusReadInputRegisters(port, slave, 1000, 27, timeoutMs);
    if (data.length < 24) throw new Error(`Respons telemetri pendek (${data.length} register).`);
    const flags = decodeTnStatusFlag(data[7] ?? 0);
    return {
        pv: toInt16(data[0] ?? 0),
        decimal_point: data[1] ?? 0,
        sv: toInt16(data[3] ?? 0),
        heating_mv: data[4] ?? 0,
        cooling_mv: data[5] ?? 0,
        run_status: flags.run_status,
        auto_manual: flags.auto_manual,
        out1_active: flags.out1_active,
        out2_active: flags.out2_active,
        at_running: flags.at_running,
        alarm_bits: decodeTnAlarmBits(data[7] ?? 0, data[11] ?? 0),
        event_bits: data[10] ?? 0,
        ct1_current: data[12] ?? 0,
        ct2_current: data[13] ?? 0,
        pattern_current: data[19] ?? 0,
        step_current: data[20] ?? 0,
        process_time: data[21] ?? 0,
        rest_time: data[23] ?? 0,
    };
}

export interface TnFast {
    pv: number;
    decimal_point: number;
    sv: number;
    heating_mv: number;
    cooling_mv: number;
    run_status: boolean;
    auto_manual: boolean;
    out1_active: boolean;
    out2_active: boolean;
    at_running: boolean;
    alarm_bits: number;
    event_bits: number;
}

/**
 * Baca ringan 12 register (1000-1011) tiap 100 ms (10 Hz) untuk live display & alarm real-time.
 * Mencakup PV, DP, SV, MV, Operation Indicator Bit (301008), EVENT Status Bit (301011),
 * dan ALARM Status Bit (301012) agar indikator alarm AL1–AL6 merespons instan sesuai datasheet.
 */
export async function readTnFast(port: any, slave: number, timeoutMs = 600): Promise<TnFast> {
    const data = await modbusReadInputRegisters(port, slave, 1000, 12, timeoutMs);
    if (data.length < 12) throw new Error(`Respons cepat pendek (${data.length} register).`);
    const flags = decodeTnStatusFlag(data[7] ?? 0);
    return {
        pv: toInt16(data[0] ?? 0),
        decimal_point: data[1] ?? 0,
        sv: toInt16(data[3] ?? 0),
        heating_mv: data[4] ?? 0,
        cooling_mv: data[5] ?? 0,
        run_status: flags.run_status,
        auto_manual: flags.auto_manual,
        out1_active: flags.out1_active,
        out2_active: flags.out2_active,
        at_running: flags.at_running,
        alarm_bits: decodeTnAlarmBits(data[7] ?? 0, data[11] ?? 0),
        event_bits: data[10] ?? 0,
    };
}
export interface BrowserLoggerOptions {
    /** Contoh: route('tn.ingest-reading', controllerId) */
    postUrl: string;
    getConnection: () => { port: any; slave: number } | null;
    /** Alias lama untuk logIntervalMs (interval pencatatan ke VPS, default 1000ms = 1 data/detik). */
    intervalMs?: number;
    /** Interval pembacaan serial dari TN Autonics (default 100ms = 10 data/detik). */
    readIntervalMs?: number;
    /** Interval pencatatan data terbaru ke VPS (default 1000ms = 1 data/detik). */
    logIntervalMs?: number;
    /** Tiap berapa tick baca penuh 27 register (default tiap 10 tick ≈ 1 detik). */
    fullEveryNTicks?: number;
    /** Jika true (default), data standby/tidak terecord (heating_mv == 0) TIDAK dikirim/disimpan ke VPS. */
    onlyLogWhenRecording?: boolean;
    /** Timeout baca cepat/full Modbus. */
    fastTimeoutMs?: number;
    fullTimeoutMs?: number;
    csrfToken?: string;
    onTick?: (info: { count: number; pv: number; decimalPoint: number }) => void;
    /** Dipanggil setiap baca serial BERHASIL (sebelum upload) — membawa data terbaru, laju baca aktual (Hz), & status record. */
    onRead?: (info: { sample: TnFast & Partial<TnTelemetry>; readHz: number; recording: boolean }) => void;
    onError?: (message: string, consecutiveFailures: number) => void;
    /** Dipanggil ketika handle port tampak mati/tersenggol sehingga host perlu auto-reconnect ke USB yg sama. */
    onLost?: (reason: string) => void;
}

function postWithTimeout(url: string, body: unknown, csrfToken: string | undefined, ms: number): Promise<void> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(csrfToken ? { 'X-CSRF-TOKEN': csrfToken } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
    })
        .then(async (res) => {
            if (!res.ok) throw new Error(`Server VPS menolak data (HTTP ${res.status}).`);
        })
        .finally(() => clearTimeout(t));
}

/**
 * Loop pembacaan USB 10 Hz + pencatatan 1 detik terpisah ke VPS:
 *  - Baca USB tiap `readIntervalMs` (default 100ms = 10 data/detik) untuk live display;
 *    baca RINGAN (8 register) tiap tick, baca PENUH (27 register) tiap N tick (~1 detik).
 *  - Catat ke VPS tiap `logIntervalMs` (default 1000ms = 1 data/detik) dengan mengambil
 *    DATA TERBARU yang berhasil dibaca — HANYA saat proses sedang terekam (`heating_mv > 0`)
 *    plus 1x data penutup saat `heating_mv` turun kembali ke 0 (data standby tidak disimpan ke VPS).
 *  - Upload jalan di antre FIFO terpisah — jaringan lambat/putus TIDAK menunda pembacaan USB.
 * Kembalikan fungsi stop().
 */
export function startBrowserLogging(options: BrowserLoggerOptions): () => void {
    const readIntervalMs = Math.max(20, options.readIntervalMs ?? 100);
    const logIntervalMs = Math.max(100, options.logIntervalMs ?? options.intervalMs ?? 1000);
    const fullEvery = Math.max(1, options.fullEveryNTicks ?? Math.max(1, Math.round(logIntervalMs / readIntervalMs)));
    const onlyLogWhenRecording = options.onlyLogWhenRecording ?? true;
    const fastTimeout = options.fastTimeoutMs ?? 500;
    const fullTimeout = options.fullTimeoutMs ?? 1000;
    let stopped = false;
    let lostTriggered = false;
    let count = 0; // data yg berhasil terkirim ke VPS
    let tick = 0;
    let failures = 0;
    let readTimer: any = null;
    let logTimer: any = null;

    // Buffer data terbaru (mode "ambil data terbaru" untuk pencatatan 1 data/detik)
    let latestFullMeta: Partial<TnTelemetry> = {};
    let latestSample: (TnFast & Partial<TnTelemetry>) | null = null;
    let hasPendingSample = false;
    let wasRecording = false;
    let firstRecordingLogged = false;
    const readTimestamps: number[] = [];

    // --- Antre upload FIFO (terpisah dari jadwal baca) ---
    const outbox: Array<{ body: unknown; tries: number }> = [];
    let pumping = false;
    let retryTimer: any = null;

    const pump = async () => {
        if (pumping || stopped) return;
        pumping = true;
        try {
            while (outbox.length > 0 && !stopped) {
                const item = outbox[0];
                try {
                    await postWithTimeout(options.postUrl, item.body, options.csrfToken, 4000);
                    outbox.shift();
                    count++;
                    const pv = (item.body as any)?.pv ?? 0;
                    const decimalPoint = (item.body as any)?.decimal_point ?? 0;
                    options.onTick?.({ count, pv, decimalPoint });
                } catch (e: any) {
                    item.tries++;
                    if (item.tries >= 3) {
                        outbox.shift();
                        options.onError?.(`Upload gagal 3x, 1 data dibuang (${e?.message || e}).`, failures);
                    }
                    break; // coba lagi nanti, urutan FIFO terjaga
                }
            }
        } finally {
            pumping = false;
        }
        if (outbox.length > 0 && !stopped && retryTimer === null) {
            retryTimer = setTimeout(() => {
                retryTimer = null;
                pump();
            }, 2000);
        }
    };

    const enqueue = (body: unknown) => {
        if (outbox.length >= 60) {
            outbox.shift(); // buang tertua saat offline lama, jangan bocor memori
            options.onError?.('Jaringan lambat: antre upload penuh, data tertua dibuang.', failures);
        }
        outbox.push({ body, tries: 0 });
        pump();
    };

    const flushLatestToLog = () => {
        if (stopped || !hasPendingSample || !latestSample) return;
        hasPendingSample = false;
        const isRecording = (latestSample.heating_mv ?? 0) > 0;
        if (onlyLogWhenRecording) {
            if (isRecording) {
                wasRecording = true;
                enqueue({ ...latestSample });
            } else if (wasRecording) {
                // Kirim tepat 1x data penutup saat heating_mv turun ke 0 agar history ditutup + snapshot tersimpan
                wasRecording = false;
                firstRecordingLogged = false;
                enqueue({ ...latestSample });
            }
            return;
        }
        enqueue({ ...latestSample });
    };

    const loop = async () => {
        if (stopped) return;
        const startedAt = Date.now();
        try {
            const conn = options.getConnection();
            if (!conn) {
                failures++;
                options.onError?.('USB tidak terhubung — logging menunggu koneksi.', failures);
            } else {
                tick++;
                // Baca penuh di tick pertama + tiap ~1 detik agar alarm/pattern/step/time selalu segar
                const isFull = tick === 1 || tick % fullEvery === 0;
                const body = isFull
                    ? await readTnTelemetry(conn.port, conn.slave, fullTimeout)
                    : await readTnFast(conn.port, conn.slave, fastTimeout);
                failures = 0;

                if (isFull) {
                    const full = body as TnTelemetry;
                    latestFullMeta = {
                        alarm_bits: full.alarm_bits,
                        event_bits: full.event_bits,
                        ct1_current: full.ct1_current,
                        ct2_current: full.ct2_current,
                        pattern_current: full.pattern_current,
                        step_current: full.step_current,
                        process_time: full.process_time,
                        rest_time: full.rest_time,
                    };
                    latestSample = { ...full };
                } else {
                    latestSample = { ...latestFullMeta, ...body };
                }
                hasPendingSample = true;

                const now = Date.now();
                readTimestamps.push(now);
                while (readTimestamps.length > 0 && now - readTimestamps[0] > 1000) {
                    readTimestamps.shift();
                }

                const isRecordingNow = (latestSample.heating_mv ?? 0) > 0;
                options.onRead?.({
                    sample: { ...latestSample },
                    readHz: readTimestamps.length,
                    recording: isRecordingNow,
                });

                // Catat langsung pembacaan pertama saat proses mulai merekam (tanpa menunggu 1 detik penuh).
                if (!firstRecordingLogged && (!onlyLogWhenRecording || isRecordingNow)) {
                    firstRecordingLogged = true;
                    flushLatestToLog();
                }
            }
        } catch (e: any) {
            failures++;
            const errMsg = e?.message || String(e);
            options.onError?.(errMsg, failures);
            const transportDead = isTransportError(e);
            // Auto-reopen: 3 gagal beruntun (atau langsung pada error transport) -> tutup + buka ulang port.
            if (failures === 3 || (transportDead && failures === 2)) {
                try {
                    const conn = options.getConnection();
                    if (conn) {
                        const activeBaud = getPortBaudRate(conn.port);
                        await closeSerialPort(conn.port).catch(() => undefined);
                        await ensurePortOpen(conn.port, activeBaud, true);
                        options.onError?.('Port USB dibuka ulang otomatis.', failures);
                    }
                } catch {
                    // Handle port lama sudah mati karena tersenggol -> serahkan ke host untuk re-scan USB yg sama
                    if (!lostTriggered) {
                        lostTriggered = true;
                        options.onLost?.(errMsg);
                    }
                }
            } else if (failures >= 5 || (transportDead && failures >= 3)) {
                if (!lostTriggered) {
                    lostTriggered = true;
                    options.onLost?.(errMsg);
                }
            }
        } finally {
            if (!stopped && !lostTriggered) {
                const elapsed = Date.now() - startedAt;
                readTimer = setTimeout(loop, Math.max(0, readIntervalMs - elapsed));
            }
        }
    };

    logTimer = setInterval(flushLatestToLog, logIntervalMs);
    readTimer = setTimeout(loop, 0);
    return () => {
        stopped = true;
        if (readTimer !== null) {
            clearTimeout(readTimer);
            readTimer = null;
        }
        if (logTimer !== null) {
            clearInterval(logTimer);
            logTimer = null;
        }
        if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
    };
}
// Mencegah 2 transaksi jalan bersamaan (mis. polling PV + test pin)
// yg akan mengacak frame request/response di bus half-duplex.
// ---------- Antrean operasi serial (mutex) ----------
// Mencegah 2 transaksi jalan bersamaan (mis. polling PV + test pin)
// yg akan mengacak frame request/response di bus half-duplex.
let opQueue: Promise<unknown> = Promise.resolve();

export function runSerialExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = opQueue.then(fn, fn);
    opQueue = run.catch(() => undefined);
    return run;
}

// ---------- Koneksi browser bersama (dipakai modal + monitoring) ----------
// Satu USB yg dipilih berlaku global di halaman ini: pilih di monitoring,
// langsung kepakai di modal pin-test, dan sebaliknya.
export interface SharedBrowserConnection {
    port: any;
    label: string;
    slave: number;
    pv: number | null;
    baudRate?: number;
    usbVendorId?: number;
    usbProductId?: number;
    portIndex?: number;
    connectedAt: number;
    /** Controller yg sedang dilayani — logger tetap setor ke sini walau pindah halaman. */
    controllerId: number;
}

let shared: SharedBrowserConnection | null = null;
let manualDisconnect = false;
const sharedListeners = new Set<() => void>();

export function getSharedBrowserConnection(): SharedBrowserConnection | null {
    return shared;
}

export function isManualUsbDisconnect(): boolean {
    return manualDisconnect;
}

export function setSharedBrowserConnection(c: SharedBrowserConnection | null): void {
    if (c) manualDisconnect = false;
    shared = c;
    sharedListeners.forEach((fn) => {
        try {
            fn();
        } catch {
            // abaikan
        }
    });
}

/** Putus koneksi secara sengaja oleh user (tombol Putus): matikan auto-reconnect dan hapus sesi tersimpan. */
export async function disconnectSharedBrowserConnection(): Promise<void> {
    manualDisconnect = true;
    const prev = shared;
    saveUsbSession(null);
    shared = null;
    if (prev?.port) {
        await closeSerialPort(prev.port).catch(() => undefined);
    }
    sharedListeners.forEach((fn) => {
        try {
            fn();
        } catch {
            // abaikan
        }
    });
}

export function subscribeSharedBrowserConnection(fn: () => void): () => void {
    sharedListeners.add(fn);
    return () => {
        sharedListeners.delete(fn);
    };
}

// ---------- Status logging (ditulis host logger, dibaca bar/monitor) ----------
export interface BrowserLogStats {
    active: boolean;
    /** True saat USB tersenggol/terputus dan host sedang menyambung ulang otomatis ke USB yg sama. */
    reconnecting: boolean;
    /** True saat proses retort sedang terekam ke VPS (heating_mv > 0); false saat standby. */
    recording: boolean;
    count: number;
    /** PV mentah (INT16 raw register). Diskalakan dengan decimalPoint. */
    pv: number | null;
    /** Decimal point aktif (301002: 0..3). */
    decimalPoint: number;
    /** Kecepatan baca serial aktual (jumlah pembacaan sukses dalam 1 detik terakhir). */
    readHz: number;
    /** Baudrate serial aktif (default 9600 bps). */
    baudRate: number;
    /** Data pembacaan USB terbaru (diperbarui ~10 Hz untuk live display monitor). */
    latestSample: (TnFast & Partial<TnTelemetry>) | null;
    /** Waktu baca serial terakhir yg BERHASIL (ms epoch). null = belum pernah. */
    lastReadAt: number | null;
    lastError: string | null;
    controllerId: number | null;
}

let logStats: BrowserLogStats = {
    active: false,
    reconnecting: false,
    recording: false,
    count: 0,
    pv: null,
    decimalPoint: 0,
    readHz: 0,
    baudRate: DEFAULT_BAUD,
    latestSample: null,
    lastReadAt: null,
    lastError: null,
    controllerId: null,
};
const logStatsListeners = new Set<() => void>();

export function getBrowserLogStats(): BrowserLogStats {
    return logStats;
}

export function setBrowserLogStats(patch: Partial<BrowserLogStats>): void {
    logStats = { ...logStats, ...patch };
    logStatsListeners.forEach((fn) => {
        try {
            fn();
        } catch {
            // abaikan
        }
    });
}

export function subscribeBrowserLogStats(fn: () => void): () => void {
    logStatsListeners.add(fn);
    return () => {
        logStatsListeners.delete(fn);
    };
}

const USB_SESSION_KEY = 'scada_browser_usb';

export interface UsbSession {
    controllerId: number;
    slave: number;
    label: string;
    portIndex: number;
    usbVendorId?: number;
    usbProductId?: number;
}

/** Ingat pilihan USB agar bisa tersambung lagi otomatis setelah refresh/pindah halaman. */
export function saveUsbSession(s: UsbSession | null): void {
    try {
        if (!s) localStorage.removeItem(USB_SESSION_KEY);
        else localStorage.setItem(USB_SESSION_KEY, JSON.stringify(s));
    } catch {
        // abaikan (mode privat dsb.)
    }
}

export function loadUsbSession(): UsbSession | null {
    try {
        const raw = localStorage.getItem(USB_SESSION_KEY);
        return raw ? (JSON.parse(raw) as UsbSession) : null;
    } catch {
        return null;
    }
}
