#!/usr/bin/env python3
"""
SCADA Retort - Local USB Agent (jalan di LAPTOP / PC pabrik yg colok USB RS485).

Kenapa perlu ini:
  - Web di VPS tidak bisa melihat COM port laptop (browser/server terpisah).
  - Agent ini jalan di laptop (http://127.0.0.1:8765), membaca COM lokal
    via scripts/modbus_bridge.py, dan bisa diakses langsung oleh halaman web
    VPS via JavaScript (fetch ke localhost).
  - Jadi: buka web VPS -> pilih "Laptop Saya" -> daftar COM laptop muncul
    -> Test/Select langsung terhubung. Pindah colok ke PC lain = tinggal
    jalankan agent ini di PC itu. Mirip pola SaaS + edge agent.

Cara pakai (di laptop yg colok USB RS485):
  1. Install dependency: pip install pymodbus pyserial
  2. Jalankan: python scripts/local_agent.py [--port 8765]
     atau double-click START_LOCAL_AGENT.bat (Windows)
  3. Biarkan jalan, lalu buka web VPS -> Test Pin & Relay -> tab
     "Serial Port Settings" -> Sumber: "Laptop Saya".
  4. Klik "Scan Ports" / pilih COM -> "Test" -> "Select".

Tidak butuh dependensi baru selain pymodbus + pyserial (stdlib http.server).
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BRIDGE_SCRIPT = os.path.join(BASE_DIR, "modbus_bridge.py")
CONFIG_FILE = os.path.join(BASE_DIR, "agent_config.json")
AGENT_VERSION = "1.0.0"

DEFAULTS = {
    "baud": 115200,
    "parity": "N",
    "stopbits": 2,
    "timeout": 1.0,
}


def load_config():
    try:
        if os.path.exists(CONFIG_FILE):
            with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return {"selected_port": None, "mode": "auto"}


def save_config(cfg):
    try:
        with open(CONFIG_FILE, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
    except Exception:
        pass


def run_bridge(args, timeout=30):
    """Panggil modbus_bridge.py dan kembalikan dict hasil JSON."""
    try:
        proc = subprocess.run(
            [sys.executable, "-u", BRIDGE_SCRIPT] + args,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = (proc.stdout or "").strip()
        try:
            return json.loads(out) if out else {
                "success": False,
                "error": (proc.stderr or "empty bridge output")[:500],
            }
        except json.JSONDecodeError:
            return {"success": False, "error": "Invalid bridge output: " + out[:500]}
    except subprocess.TimeoutExpired:
        return {"success": False, "error": "Bridge timeout"}
    except Exception as e:
        return {"success": False, "error": str(e)}


def model_default_slave(model):
    m = (model or "").upper()
    if m == "TNS":
        return 1
    if m == "TNH":
        return 2
    return 3  # TNL default


class AgentHandler(BaseHTTPRequestHandler):
    server_version = "ScadaRetortAgent/" + AGENT_VERSION

    def log_message(self, fmt, *args):
        sys.stderr.write("agent: " + fmt % args + "\n")

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")

    def _json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"

        if path == "/api/health":
            cfg = load_config()
            return self._json({
                "success": True,
                "agent": "scada-retort-local-agent",
                "version": AGENT_VERSION,
                "selected_port": cfg.get("selected_port"),
                "mode": cfg.get("mode", "auto"),
            })

        if path == "/api/ports":
            result = run_bridge(["list_ports"], timeout=15)
            result["source"] = "laptop"
            return self._json(result)

        if path == "/api/status":
            cfg = load_config()
            ports = run_bridge(["list_ports"], timeout=15)
            return self._json({
                "success": True,
                "selected_port": cfg.get("selected_port"),
                "mode": cfg.get("mode", "auto"),
                "ports": ports.get("ports", []),
            })

        return self._json({"success": False, "error": "Not found: " + path}, 404)

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        try:
            raw = self.rfile.read(length).decode("utf-8")
            return json.loads(raw) if raw else {}
        except Exception:
            return {}

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        body = self._read_body()

        baud = str(body.get("baud") or DEFAULTS["baud"])
        parity = str(body.get("parity") or DEFAULTS["parity"])
        stopbits = str(body.get("stopbits") or DEFAULTS["stopbits"])
        timeout = str(body.get("timeout") or DEFAULTS["timeout"])
        model = body.get("model") or ""
        slave = body.get("slave")
        if slave is None or slave == "":
            slave = model_default_slave(model) if model else 1
        slave = str(slave)

        if path == "/api/test":
            port = (body.get("port") or "").strip()
            if not port or port.upper() == "AUTO":
                # Tanpa port spesifik: cari port yg merespons utk slave ini
                scan = run_bridge(
                    ["--baud", baud, "--parity", parity, "--stopbits", stopbits,
                     "--timeout", timeout, "scan_ports", "--slave", slave],
                    timeout=40,
                )
                if scan.get("success") and scan.get("port"):
                    port = scan["port"]
                    test = run_bridge(
                        ["--port", port, "--baud", baud, "--parity", parity,
                         "--stopbits", stopbits, "--timeout", timeout,
                         "test_connection", "--slave", slave],
                        timeout=20,
                    )
                    test["port"] = port
                    test["source"] = "laptop"
                    return self._json(test)
                ports = run_bridge(["list_ports"], timeout=15)
                return self._json({
                    "success": False,
                    "port": None,
                    "message": "Tidak ada port Modbus yang merespons di laptop ini.",
                    "available_ports": [p.get("device") for p in ports.get("ports", [])],
                    "source": "laptop",
                })
            test = run_bridge(
                ["--port", port, "--baud", baud, "--parity", parity,
                 "--stopbits", stopbits, "--timeout", timeout,
                 "test_connection", "--slave", slave],
                timeout=20,
            )
            test["source"] = "laptop"
            if test.get("success"):
                regs = test.get("data") or []
                pv = (regs[0] / 10) if regs else None
                test["message"] = f"Koneksi laptop ke {port} berhasil! Respons controller diterima" + (f" (PV: {pv:.1f} °C)." if pv is not None else ".")
                test["pv"] = pv
            else:
                test["message"] = f"Koneksi laptop ke {port} gagal: {test.get('error', 'Unknown error')}"
            return self._json(test)

        if path == "/api/scan":
            # Coba slave yg diminta dulu, lalu fallback 1,2,3 agar pindah
            # colok ke controller lain tetap ketemu.
            slaves_to_try = [slave]
            for s in ["1", "2", "3"]:
                if s not in slaves_to_try:
                    slaves_to_try.append(s)
            tried = []
            for s in slaves_to_try:
                scan = run_bridge(
                    ["--baud", baud, "--parity", parity, "--stopbits", stopbits,
                     "--timeout", timeout, "scan_ports", "--slave", s],
                    timeout=40,
                )
                tried.append(s)
                if scan.get("success") and scan.get("port"):
                    cfg = load_config()
                    cfg["selected_port"] = scan["port"]
                    cfg["mode"] = "manual"
                    save_config(cfg)
                    return self._json({
                        "success": True,
                        "port": scan["port"],
                        "slave": int(s),
                        "message": f"Port {scan['port']} ditemukan dan merespons (slave {s}). Port telah dipilih di laptop ini.",
                        "source": "laptop",
                    })
            ports = run_bridge(["list_ports"], timeout=15)
            return self._json({
                "success": False,
                "port": None,
                "message": "Tidak ada port Modbus yang merespons di laptop ini. Cek kabel A/B dan power controller.",
                "available_ports": [p.get("device") for p in ports.get("ports", [])],
                "slaves_tried": tried,
                "source": "laptop",
            })

        if path == "/api/select":
            port = (body.get("port") or "").strip()
            mode = (body.get("mode") or "manual").strip().lower()
            cfg = load_config()
            if mode == "auto" or not port:
                cfg["selected_port"] = None
                cfg["mode"] = "auto"
                save_config(cfg)
                return self._json({
                    "success": True,
                    "message": "Mode auto-detect diaktifkan di laptop ini.",
                    "serial_port": None,
                    "source": "laptop",
                })
            cfg["selected_port"] = port
            cfg["mode"] = "manual"
            save_config(cfg)
            return self._json({
                "success": True,
                "message": f"Port laptop di-set ke {port}.",
                "serial_port": port,
                "source": "laptop",
            })

        if path == "/api/toggle-pin":
            port = (body.get("port") or "").strip()
            channel = (body.get("channel") or "").strip()
            if not channel:
                return self._json({"success": False, "message": "Channel wajib diisi."}, 422)
            if not port or port.upper() == "AUTO":
                cfg = load_config()
                port = cfg.get("selected_port") or ""
            if not port:
                return self._json({
                    "success": False,
                    "message": "Belum ada port dipilih di laptop ini. Scan / pilih COM dulu.",
                }, 422)
            result = run_bridge(
                ["--port", port, "--baud", baud, "--parity", parity,
                 "--stopbits", stopbits, "--timeout", timeout,
                 "toggle_pin", "--slave", slave, "--channel", channel],
                timeout=30,
            )
            result["source"] = "laptop"
            if result.get("success"):
                return self._json({
                    "success": True,
                    "message": result.get("message") or f"Pin {channel} berhasil diaktifkan selama 2 detik (via {port}).",
                    "channel": channel,
                    "source": "laptop",
                })
            return self._json({
                "success": False,
                "message": f"Test Pin {channel} gagal via {port}: {result.get('error', 'Unknown error')}",
                "source": "laptop",
            }, 422)

        return self._json({"success": False, "error": "Not found: " + path}, 404)


def main():
    parser = argparse.ArgumentParser(description="SCADA Retort Local USB Agent")
    parser.add_argument("--port", type=int, default=8765, help="Port HTTP agent (default 8765)")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1)")
    args = parser.parse_args()

    if not os.path.exists(BRIDGE_SCRIPT):
        print(f"ERROR: tidak ketemu {BRIDGE_SCRIPT}", file=sys.stderr)
        sys.exit(1)

    try:
        import serial  # noqa: F401
    except ImportError:
        print("WARNING: pyserial belum terinstall. Jalankan: pip install pymodbus pyserial", file=sys.stderr)

    server = ThreadingHTTPServer((args.host, args.port), AgentHandler)
    print(f"SCADA Local Agent v{AGENT_VERSION} jalan di http://{args.host}:{args.port}")
    print("Biarkan window ini terbuka, lalu buka web VPS -> pilih sumber 'Laptop Saya'.")
    print("Health: GET /api/health | Ports: GET /api/ports")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nAgent dihentikan.")


if __name__ == "__main__":
    main()
