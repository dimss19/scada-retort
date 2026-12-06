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

const DEFAULT_BAUD = 9600;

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

export async function ensurePortOpen(port: any, baudRate = DEFAULT_BAUD, force = false): Promise<void> {
    if (force) {
        try {
            await port.close();
        } catch {
            // abaikan
        }
    } else if (port.readable && port.writable) {
        return; // sudah terbuka
    }
    try {
        await port.open({ baudRate, dataBits: 8, stopBits: 2, parity: 'none', flowControl: 'none' });
    } catch (e: any) {
        // Sudah terbuka di tab ini
        if (e?.name === 'InvalidStateError') return;
        throw e;
    }
    // Banyak converter RS485 murah (CH340) butuh DTR/RTS aktif agar bisa TX.
    try {
        await port.setSignals?.({ dataTerminalReady: true, requestToSend: true });
    } catch {
        // abaikan — tidak semua adapter mendukung
    }
}

export async function closeSerialPort(port: any): Promise<void> {
    try {
        await port.close();
    } catch {
        // abaikan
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

/** Buang byte basi di buffer OS (sisa sesi sebelumnya) agar respons pertama valid. */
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
                timer = setTimeout(() => resolve({ __timeout: true }), 80);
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
            await ensurePortOpen(port, DEFAULT_BAUD, true);
            return transactOnce(port, frame, expectedLen, timeoutMs);
        }
    });
}

async function transactOnce(port: any, frame: Uint8Array, expectedLen: number, timeoutMs: number): Promise<Uint8Array> {
    await ensurePortOpen(port);
    // jeda antar-frame agar bus RS485 half-duplex stabil
    await sleep(30);
    await flushInput(port);
    await writeFrame(port, frame);
    const resp = await readExact(port, expectedLen, timeoutMs);
    if (!checkCrc(resp)) throw new Error('CRC Modbus tidak valid — kemungkinan noise kabel / baudrate salah.');
    return resp;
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
    if (resp[1] === 0x86) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat tulis register.`);
}

export async function modbusWriteSingleCoil(port: any, slave: number, addr: number, on: boolean, timeoutMs = 1500): Promise<void> {
    const frame = buildWriteSingleCoilFrame(slave, addr, on);
    const resp = await transact(port, frame, 8, timeoutMs);
    if (resp[1] === 0x85) throw new Error(`Modbus exception 0x${resp[2].toString(16)} saat tulis coil.`);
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

/** Test koneksi: baca PV di input register 1000 (mirror modbus_bridge.test_connection). */
export async function testModbusConnection(port: any, slave: number, timeoutMs = 1200): Promise<{ pv: number | null; raw: number[] }> {
    const raw = await modbusReadInputRegisters(port, slave, 1000, 1, timeoutMs);
    return { pv: raw.length > 0 ? raw[0] / 10 : null, raw };
}

/** RUN/STOP via coil 0: 0 = RUN, 1 = STOP (mirror TnMonitorController::toggleRunStop). */
export async function setRunStopViaBrowser(port: any, slave: number, run: boolean): Promise<void> {
    await modbusWriteSingleCoil(port, slave, 0, !run);
}

/**
 * Toggle pin OUT/ALARM — mirror scripts/modbus_bridge.py::toggle_pin.
 * OUT1/OUT2: mode manual + MV 100% selama 3 detik lalu kembalikan.
 * AL1..AL6: set alarm absolute-high selama 2 detik lalu reset.
 */
export async function togglePinViaBrowser(port: any, slave: number, channel: string): Promise<string> {
    const ch = channel.toUpperCase();
    await modbusWriteSingleRegister(port, slave, 0, 0);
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
        await modbusWriteSingleRegister(port, slave, base, 0x0005);
        await modbusWriteSingleRegister(port, slave, base + 2, 100);
        await modbusWriteSingleRegister(port, slave, base + 7, idx);
        await sleep(2000);
        await modbusWriteSingleRegister(port, slave, base, 0);
        return `${ch} (Alarm ${idx}) berhasil di-trigger aktif selama 2 detik.`;
    }
    throw new Error(`Kanal ${channel} tidak dikenal`);
}

/** Scan daftar port browser: buka satu-per-satu, coba baca PV. Kembalikan port yg merespons. */
export async function scanBrowserPorts(
    ports: any[],
    slaves: number[],
    onProgress?: (label: string) => void,
): Promise<{ port: any; index: number; slave: number; pv: number | null }> {
    let lastErr = '';
    for (let i = 0; i < ports.length; i++) {
        const port = ports[i];
        for (const slave of slaves) {
            try {
                onProgress?.(`Mencoba ${describeSerialPort(port, i)} slave ${slave}...`);
                await ensurePortOpen(port);
                const { pv } = await testModbusConnection(port, slave);
                return { port, index: i, slave, pv };
            } catch (e: any) {
                lastErr = e?.message || String(e);
            }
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

/** Baca 27 input register sekaligus (sama seperti modbus_bridge read_all). */
export async function readTnTelemetry(port: any, slave: number, timeoutMs = 1200): Promise<TnTelemetry> {
    const data = await modbusReadInputRegisters(port, slave, 1000, 27, timeoutMs);
    if (data.length < 24) throw new Error(`Respons telemetri pendek (${data.length} register).`);
    const flags = decodeTnStatusFlag(data[7] ?? 0);
    return {
        pv: data[0] ?? 0,
        decimal_point: data[1] ?? 0,
        sv: data[3] ?? 0,
        heating_mv: data[4] ?? 0,
        cooling_mv: data[5] ?? 0,
        run_status: flags.run_status,
        auto_manual: flags.auto_manual,
        out1_active: flags.out1_active,
        out2_active: flags.out2_active,
        at_running: flags.at_running,
        alarm_bits: data[11] ?? 0,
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
}

/**
 * Baca ringan 8 register (1000-1007, ~21 byte ≈ 25ms di kabel) untuk
 * display tiap detik. Baca penuh 27 register hanya tiap beberapa detik
 * untuk history. Field lain diisi default server-side (nullable).
 */
export async function readTnFast(port: any, slave: number, timeoutMs = 600): Promise<TnFast> {
    const data = await modbusReadInputRegisters(port, slave, 1000, 8, timeoutMs);
    if (data.length < 8) throw new Error(`Respons cepat pendek (${data.length} register).`);
    const flags = decodeTnStatusFlag(data[7] ?? 0);
    return {
        pv: data[0] ?? 0,
        decimal_point: data[1] ?? 0,
        sv: data[3] ?? 0,
        heating_mv: data[4] ?? 0,
        cooling_mv: data[5] ?? 0,
        run_status: flags.run_status,
        auto_manual: flags.auto_manual,
    };
}
export interface BrowserLoggerOptions {
    /** Contoh: route('tn.ingest-reading', controllerId) */
    postUrl: string;
    getConnection: () => { port: any; slave: number } | null;
    intervalMs?: number;
    /** Tiap berapa tick baca penuh 27 register (default tiap 5 tick). */
    fullEveryNTicks?: number;
    /** Timeout baca cepat/full Modbus — fail fast agar jadwal 1 detik terjaga. */
    fastTimeoutMs?: number;
    fullTimeoutMs?: number;
    csrfToken?: string;
    onTick?: (info: { count: number; pv: number }) => void;
    /** Dipanggil setiap baca serial BERHASIL (sebelum upload) — untuk status kesehatan. */
    onRead?: () => void;
    onError?: (message: string, consecutiveFailures: number) => void;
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
 * Loop baca tiap `intervalMs` (default 1000ms):
 *  - baca RINGAN (8 register, timeout pendek) tiap tick untuk display;
 *  - baca PENUH (27 register) tiap N tick untuk history;
 *  - upload jalan di antre FIFO terpisah — jaringan lambat/putus TIDAK
 *    menunda jadwal baca berikutnya (urutan terjaga, retry 3x);
 *  - setelah 3 gagal beruntun, port ditutup + dibuka ulang otomatis.
 * Kembalikan fungsi stop().
 */
export function startBrowserLogging(options: BrowserLoggerOptions): () => void {
    const intervalMs = options.intervalMs ?? 1000;
    const fullEvery = Math.max(1, options.fullEveryNTicks ?? 5);
    const fastTimeout = options.fastTimeoutMs ?? 600;
    const fullTimeout = options.fullTimeoutMs ?? 1500;
    let stopped = false;
    let count = 0; // data yg berhasil terkirim
    let tick = 0;
    let failures = 0;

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
                    options.onTick?.({ count, pv });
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
                const isFull = tick % fullEvery === 0;
                const body = isFull
                    ? await readTnTelemetry(conn.port, conn.slave, fullTimeout)
                    : await readTnFast(conn.port, conn.slave, fastTimeout);
                failures = 0;
                options.onRead?.();
                enqueue(body);
            }
        } catch (e: any) {
            failures++;
            options.onError?.(e?.message || String(e), failures);
            // Auto-reopen: 3 gagal beruntun → tutup + buka ulang port.
            if (failures === 3) {
                try {
                    const conn = options.getConnection();
                    if (conn) {
                        await closeSerialPort(conn.port).catch(() => undefined);
                        await ensurePortOpen(conn.port);
                        options.onError?.('Port USB dibuka ulang otomatis.', failures);
                    }
                } catch {
                    // biarkan tick berikutnya mencoba lagi
                }
            }
        } finally {
            if (!stopped) {
                const elapsed = Date.now() - startedAt;
                setTimeout(loop, Math.max(0, intervalMs - elapsed));
            }
        }
    };

    setTimeout(loop, 0);
    return () => {
        stopped = true;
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
    connectedAt: number;
    /** Controller yg sedang dilayani — logger tetap setor ke sini walau pindah halaman. */
    controllerId: number;
}

let shared: SharedBrowserConnection | null = null;
const sharedListeners = new Set<() => void>();

export function getSharedBrowserConnection(): SharedBrowserConnection | null {
    return shared;
}

export function setSharedBrowserConnection(c: SharedBrowserConnection | null): void {
    shared = c;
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
    count: number;
    /** PV mentah (raw register, bagi 10 untuk °C). Diupdate tiap tick tanpa menyentuh koneksi shared. */
    pv: number | null;
    /** Waktu baca serial terakhir yg BERHASIL (ms epoch).null = belum pernah. */
    lastReadAt: number | null;
    lastError: string | null;
    controllerId: number | null;
}

let logStats: BrowserLogStats = { active: false, count: 0, pv: null, lastReadAt: null, lastError: null, controllerId: null };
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
