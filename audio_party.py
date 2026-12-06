#!/usr/bin/env python3
"""
Audio Party — host side.

Captures this PC's audio and streams it over the local network. Anyone on the
same Wi-Fi opens the printed URL on their phone/PC, taps "Join", and hears the
audio through whatever they have plugged in (earphones, BT buds, a speaker).

Every listener plays each chunk at the same moment: "capture time + room
delay" on the host's clock. Listeners sync their clocks to the host, so they
are in step with each other and the host can set the video player's audio
delay once for everyone.

Runtime: Python 3.9+ stdlib + PipeWire's `pw-record`. The web UI is a
prebuilt React app in web/dist (build it once with `npm run build` in web/).
"""

import argparse
import array
import json
import math
import mimetypes
import os
import queue
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

WEB_DIR = Path(__file__).resolve().parent / "web"
DIST_DIR = WEB_DIR / "dist"
VIRTUAL_SINK_NAME = "audio-party"
CHUNK_MS = 20                # capture granularity sent to listeners
MAX_QUEUE_MS = 1000          # per-listener backlog before we drop it to catch up
SILENCE_AFTER_MS = 100       # inject silence if capture goes quiet (keeps links alive)
DEFAULT_DELAY_MS = 300       # capture → listener's ears, the same for everyone
MIN_DELAY_MS, MAX_DELAY_MS = 80, 2000

# Stream framing: every chunk is [seq u32][flags u32][t f64 ms][PCM s16le].
# t is the host-clock time of the chunk's first sample.
FRAME_HEADER = struct.Struct("<IId")
FLAG_CALIBRATION = 1
CONTROL_SEQ = 0xFFFFFFFF     # control frame: flags carries a close reason
CLOSE_CODES = {"removed": 1, "blocked": 2, "replaced": 3, "ended": 4}

CAL_LEAD_MS = 600            # time between "Run test" and the first tick
CAL_DURATION_MS = 8000
CAL_BEAT_MS = 500            # a tick every half second…
CAL_BAR_BEATS = 4            # …with a higher-pitched tick on every 4th
CAL_TICK_MS = 40

DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
T0 = time.monotonic()


def now_ms():
    """Host clock shared with listeners (monotonic, ms since start)."""
    return (time.monotonic() - T0) * 1000.0


def log(*a):
    print("[audio-party]", *a, flush=True)


def make_tick_pattern(rate, channels):
    """One bar of the calibration metronome as raw s16le PCM."""
    frames = rate * CAL_BEAT_MS * CAL_BAR_BEATS // 1000
    tick_frames = rate * CAL_TICK_MS // 1000
    fade = rate * 3 // 1000
    pcm = array.array("h", bytes(frames * channels * 2))
    for beat in range(CAL_BAR_BEATS):
        freq = 1760.0 if beat == 0 else 880.0
        base = beat * rate * CAL_BEAT_MS // 1000
        for i in range(tick_frames):
            env = min(1.0, i / fade, (tick_frames - i) / fade)
            v = int(0.45 * 32767 * env * math.sin(2 * math.pi * freq * i / rate))
            for c in range(channels):
                pcm[(base + i) * channels + c] = v
    return pcm.tobytes()


# --------------------------------------------------------------------------- #
# Listener hub: fan-out of PCM chunks to every connected client
# --------------------------------------------------------------------------- #
class Hub:
    def __init__(self, rate, channels, delay_ms):
        self.rate = rate
        self.channels = channels
        self.frame_bytes = channels * 2
        self.chunk_bytes = rate * CHUNK_MS // 1000 * self.frame_bytes
        self.max_queue = max(4, MAX_QUEUE_MS // CHUNK_MS)
        self.lock = threading.Lock()
        self.listeners = {}          # connection id -> listener
        self.next_id = 1
        self.seq = 0
        self.peak = 0.0
        self.last_audio = 0.0
        self.capturing = False
        self.stopping = threading.Event()

        # Room settings and access control (changed from the host panel).
        self.delay_ms = delay_ms
        self.locked = False          # no new devices may join
        self.admitted = set()        # devices that joined (may reconnect while locked)
        self.blocked = {}            # device id -> {"name", "addr", "at"}
        self.removed = {}            # device id -> time (ms) until which rejoin is refused

        # Calibration test.
        self.cal = None
        self.cal_count = 0
        self.tick_pattern = make_tick_pattern(rate, channels)

    # ---- access control -------------------------------------------------- #
    def admit(self, dev, addr, explicit=False):
        """Return None if the device may join, else a refusal reason.

        A removed listener's automatic reconnects are refused for a minute, but
        tapping Join again (explicit) lets them back in; blocking is for keeping
        someone out.
        """
        with self.lock:
            if dev in self.blocked:
                return "blocked"
            until = self.removed.pop(dev, None)
            if until and until > now_ms() and not explicit:
                self.removed[dev] = until
                return "removed"
            if self.locked and dev not in self.admitted:
                return "locked"
        return None

    def add(self, dev, name, addr):
        q = queue.Queue(maxsize=self.max_queue)
        entry = {"q": q, "dev": dev, "name": name, "addr": addr, "since": time.time(),
                 "dropped": 0, "close": None, "report": None}
        with self.lock:
            # Same device reconnecting (e.g. Wi-Fi blip): retire the old stream.
            for other in self.listeners.values():
                if other["dev"] == dev:
                    self._close(other, "replaced")
            lid = self.next_id
            self.next_id += 1
            self.listeners[lid] = entry
            self.admitted.add(dev)
            n = self._count()
        log(f"+ {name or 'anonymous'} ({addr}) joined — {n} listening")
        return lid, entry

    def remove(self, lid):
        with self.lock:
            info = self.listeners.pop(lid, None)
            n = self._count()
        if info and info["close"] != "replaced":
            log(f"- {info['name'] or 'anonymous'} ({info['addr']}) left — {n} listening")

    def _count(self):
        return len({l["dev"] for l in self.listeners.values() if not l["close"]})

    def _close(self, entry, reason):
        entry["close"] = reason
        q = entry["q"]
        try:
            q.put_nowait(None)           # wake the stream thread
        except queue.Full:
            try:
                q.get_nowait()
                q.put_nowait(None)
            except (queue.Empty, queue.Full):
                pass

    def kick(self, dev, block=False):
        with self.lock:
            targets = [l for l in self.listeners.values() if l["dev"] == dev]
            name = targets[0]["name"] if targets else ""
            addr = targets[0]["addr"] if targets else ""
            self.admitted.discard(dev)
            if block:
                self.blocked[dev] = {"dev": dev, "name": name, "addr": addr, "at": time.time()}
            else:
                self.removed[dev] = now_ms() + 60_000
            for l in targets:
                self._close(l, "blocked" if block else "removed")
        log(f"{'blocked' if block else 'removed'} {name or 'anonymous'} ({addr or dev})")
        return bool(targets) or block

    def unblock(self, dev):
        with self.lock:
            return self.blocked.pop(dev, None) is not None

    def end_all(self):
        with self.lock:
            for l in self.listeners.values():
                self._close(l, "ended")

    # ---- calibration ------------------------------------------------------ #
    def start_calibration(self):
        with self.lock:
            if self.cal and now_ms() < self.cal["end"]:
                return None
            self.cal_count += 1
            start = now_ms() + CAL_LEAD_MS
            self.cal = {"id": self.cal_count, "start": start, "end": start + CAL_DURATION_MS,
                        "delayMs": self.delay_ms, "results": {},
                        "expected": sorted({l["dev"] for l in self.listeners.values()
                                            if not l["close"]})}
            return dict(self.cal)

    def cancel_calibration(self):
        with self.lock:
            if self.cal and now_ms() < self.cal["end"]:
                self.cal["end"] = now_ms()
                self.cal["cancelled"] = True

    def _calibration_pcm(self, t):
        """Replace the audio with metronome ticks while a test is running."""
        cal = self.cal
        if not cal or not (cal["start"] <= t < cal["end"]):
            return None
        pattern = self.tick_pattern
        offset = int((t - cal["start"]) * self.rate / 1000) * self.frame_bytes % len(pattern)
        piece = pattern[offset:offset + self.chunk_bytes]
        if len(piece) < self.chunk_bytes:
            piece += pattern[:self.chunk_bytes - len(piece)]
        return piece

    # ---- fan-out ----------------------------------------------------------- #
    def broadcast(self, pcm, t):
        flags = 0
        tone = self._calibration_pcm(t)
        if tone is not None:
            pcm, flags = tone, FLAG_CALIBRATION
        self.seq = (self.seq + 1) & 0x7FFFFFFF
        frame = FRAME_HEADER.pack(self.seq, flags, t) + pcm
        with self.lock:
            targets = [l for l in self.listeners.values() if not l["close"]]
        for l in targets:
            q = l["q"]
            try:
                q.put_nowait(frame)
            except queue.Full:
                # Listener can't keep up (weak Wi-Fi). Throw away its backlog so it
                # rejoins "live" instead of drifting further and further behind.
                l["dropped"] += 1
                try:
                    while True:
                        q.get_nowait()
                except queue.Empty:
                    pass
                try:
                    q.put_nowait(frame)
                except queue.Full:
                    pass

    # ---- reports & status ---------------------------------------------------- #
    def report(self, dev, data):
        """Store a listener's playback stats; return what it should know."""
        with self.lock:
            for l in self.listeners.values():
                if l["dev"] == dev and not l["close"]:
                    l["report"] = data
                    l["report_at"] = time.time()
            cal = self.cal
            result = data.get("calResult")
            if cal and isinstance(result, dict) and result.get("calId") == cal["id"]:
                name = next((l["name"] for l in self.listeners.values() if l["dev"] == dev), "")
                cal["results"][dev] = dict(result, name=name)
            reply = {"delayMs": self.delay_ms, "now": now_ms()}
            if cal:
                reply["cal"] = {"id": cal["id"], "start": cal["start"], "end": cal["end"],
                                "acked": dev in cal["results"]}
            return reply

    def calibration_status(self):
        cal = self.cal
        if not cal:
            return None
        t = now_ms()
        state = ("pending" if t < cal["start"] else "running" if t < cal["end"] else "done")
        if cal.get("cancelled"):
            state = "cancelled"
        return {"id": cal["id"], "state": state, "delayMs": cal["delayMs"],
                "startsInMs": max(0, cal["start"] - t), "remainingMs": max(0, cal["end"] - t),
                "durationMs": cal["end"] - cal["start"], "expected": cal["expected"],
                "results": cal["results"]}

    def status(self):
        now = time.time()
        with self.lock:
            ls = [{"dev": l["dev"], "name": l["name"], "addr": l["addr"],
                   "seconds": int(now - l["since"]), "dropped": l["dropped"],
                   "report": l["report"] if now - l.get("report_at", 0) < 5 else None}
                  for l in self.listeners.values() if not l["close"]]
            blocked = list(self.blocked.values())
        return {"listeners": ls, "blocked": blocked, "peak": round(self.peak, 3),
                "capturing": self.capturing, "audioActive": now - self.last_audio < 1.0,
                "delayMs": self.delay_ms, "locked": self.locked,
                "calibration": self.calibration_status()}


# --------------------------------------------------------------------------- #
# Audio capture
# --------------------------------------------------------------------------- #
def build_capture_cmd(args):
    if args.cmd:
        return args.cmd.split() if isinstance(args.cmd, str) else args.cmd
    if not shutil.which("pw-record"):
        sys.exit("pw-record not found. Install PipeWire tools, or pass --cmd with a "
                 "command that writes raw s16le PCM to stdout (e.g. parec/ffmpeg).")
    base = ["pw-record", "--raw", "--format", "s16", "--rate", str(args.rate),
            "--channels", str(args.channels), "--latency", "10ms"]
    if args.mode == "virtual":
        # The recording stream itself registers as a sink called "Audio Party".
        # Anything played into it goes ONLY to listeners — PC speakers stay silent.
        props = (f"{{ media.class=Audio/Sink node.name={VIRTUAL_SINK_NAME} "
                 f"node.description=\"Audio Party\" }}")
    else:
        # Mirror whatever is playing on the default output (speakers keep playing).
        props = "{ stream.capture.sink=true }"
    return base + ["-P", props, "-"]


def wpctl_default_sink_id():
    try:
        out = subprocess.run(["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"],
                             capture_output=True, text=True, timeout=3).stdout
        first = out.splitlines()[0]          # "id 57, type PipeWire:Interface:Node"
        return int(first.split()[1].rstrip(","))
    except Exception:
        return None


def find_node_id(node_name, timeout=3.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            dump = json.loads(subprocess.run(["pw-dump"], capture_output=True,
                                             text=True, timeout=3).stdout)
            for obj in dump:
                props = (obj.get("info") or {}).get("props") or {}
                if (obj.get("type") == "PipeWire:Interface:Node"
                        and props.get("node.name") == node_name):
                    return obj["id"]
        except Exception:
            pass
        time.sleep(0.2)
    return None


class Capture(threading.Thread):
    def __init__(self, hub, args):
        super().__init__(daemon=True)
        self.hub, self.args = hub, args
        self.cmd = build_capture_cmd(args)
        self.proc = None
        self.prev_default_sink = None

    def _set_virtual_default(self):
        if not shutil.which("wpctl") or not shutil.which("pw-dump"):
            log("wpctl/pw-dump missing — pick \"Audio Party\" as output in your sound settings.")
            return
        self.prev_default_sink = wpctl_default_sink_id()
        nid = find_node_id(VIRTUAL_SINK_NAME)
        if nid is None:
            log("couldn't find the virtual sink — pick \"Audio Party\" in sound settings manually.")
            return
        subprocess.run(["wpctl", "set-default", str(nid)], capture_output=True)
        log("\"Audio Party\" is now the default output. Your speakers are silent; "
            "audio goes to listeners only.")

    def restore_default_sink(self):
        if self.prev_default_sink is not None:
            subprocess.run(["wpctl", "set-default", str(self.prev_default_sink)],
                           capture_output=True)
            log("restored your original audio output.")
            self.prev_default_sink = None

    def run(self):
        hub = self.hub
        silence = bytes(hub.chunk_bytes)
        bytes_per_ms = hub.rate * hub.frame_bytes / 1000
        next_t = None                # timestamp the next chunk should carry
        first_start = True
        while not hub.stopping.is_set():
            self.proc = subprocess.Popen(self.cmd, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL)
            hub.capturing = True
            if first_start and self.args.mode == "virtual" and not self.args.cmd:
                threading.Thread(target=self._set_virtual_default, daemon=True).start()
            first_start = False
            fd = self.proc.stdout.fileno()
            buf = bytearray()
            while not hub.stopping.is_set():
                ready, _, _ = select.select([fd], [], [], SILENCE_AFTER_MS / 1000)
                now = now_ms()
                if not ready:
                    # Nothing is playing (a virtual sink idles with no data). Send
                    # silence so connections stay alive and dead ones get noticed.
                    hub.peak = 0.0
                    if next_t is None or now - next_t > 500:
                        next_t = now - SILENCE_AFTER_MS
                    while next_t + CHUNK_MS <= now:
                        hub.broadcast(silence, next_t)
                        next_t += CHUNK_MS
                    continue
                data = os.read(fd, 65536)
                if not data:
                    break                    # capture process died
                buf += data
                while len(buf) >= hub.chunk_bytes:
                    # The newest byte was captured ~now, so the first byte of
                    # the buffer is len(buf) worth of audio older than that.
                    measured = now - len(buf) / bytes_per_ms
                    if next_t is None or abs(measured - next_t) > 60:
                        next_t = measured    # discontinuity: jump to the clock
                    else:
                        next_t += (measured - next_t) * 0.02   # follow slowly, no jitter
                    chunk = bytes(buf[:hub.chunk_bytes])
                    del buf[:hub.chunk_bytes]
                    samples = array.array("h", chunk)
                    peak = max(max(samples), -min(samples)) / 32768
                    hub.peak = max(peak, hub.peak * 0.85)
                    if peak > 0.001:
                        hub.last_audio = time.time()
                    hub.broadcast(chunk, next_t)
                    next_t += CHUNK_MS
            hub.capturing = False
            if self.proc.poll() is None:
                self.proc.kill()
            if not hub.stopping.is_set():
                log("capture stopped unexpectedly — restarting in 1s")
                time.sleep(1)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
        self.restore_default_sink()


# --------------------------------------------------------------------------- #
# HTTP: serves the web app, the PCM stream and a small JSON API
# --------------------------------------------------------------------------- #
def make_handler(hub, room):
    admin_ips = {"127.0.0.1", "::1", *room["ips"]}

    class Handler(BaseHTTPRequestHandler):
        server_version = "AudioParty/0.2"
        # Keep-alive lets /api/time round trips reuse a connection, which keeps
        # the clock-sync measurement symmetric (no TCP handshake in one leg).
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass  # keep the console readable

        def _send(self, code, body, ctype, cache="no-store"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code=200):
            self._send(code, json.dumps(obj).encode(), "application/json")

        def _is_admin(self):
            # Only the PC running the party may control it.
            return self.client_address[0] in admin_ips

        def _static(self, rel):
            path = (DIST_DIR / rel).resolve()
            if DIST_DIR not in path.parents or not path.is_file():
                return self._send(404, b"not found", "text/plain")
            ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "image/svg+xml"):
                ctype += "; charset=utf-8"
            # Vite puts a content hash in asset names, so those can be cached forever.
            cache = ("public, max-age=31536000, immutable" if rel.startswith("assets/")
                     else "no-store")
            self._send(200, path.read_bytes(), ctype, cache)

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > 65536:
                self.close_connection = True     # unread body: can't reuse the socket
                return {}
            if n <= 0:
                return {}
            try:
                data = json.loads(self.rfile.read(n))
                return data if isinstance(data, dict) else {}
            except ValueError:
                return {}

        def do_GET(self):
            url = urlparse(self.path)
            p = url.path
            if p == "/api/time":
                return self._json({"t": now_ms()})
            if p == "/api/status":
                return self._json(self._status())
            if p == "/stream":
                return self._stream(parse_qs(url.query))
            if p in ("/", "/index.html"):
                return self._static("index.html")
            if p in ("/host", "/host/", "/host.html"):
                return self._static("host.html")
            return self._static(p.lstrip("/"))

        def do_POST(self):
            p = urlparse(self.path).path
            body = self._body()
            if p == "/api/report":
                dev = str(body.get("dev", ""))
                if not DEVICE_ID_RE.match(dev):
                    return self._json({"error": "bad device id"}, 400)
                return self._json(hub.report(dev, body))
            if not p.startswith("/api/admin/"):
                return self._json({"error": "not found"}, 404)
            if not self._is_admin():
                return self._json({"error": "Only the host PC can do that."}, 403)
            action = p[len("/api/admin/"):]
            dev = str(body.get("dev", ""))
            if action == "remove":
                return self._json({"ok": hub.kick(dev)})
            if action == "block":
                return self._json({"ok": hub.kick(dev, block=True)})
            if action == "unblock":
                return self._json({"ok": hub.unblock(dev)})
            if action == "settings":
                if "delayMs" in body:
                    try:
                        d = int(body["delayMs"])
                    except (TypeError, ValueError):
                        return self._json({"error": "delayMs must be a number"}, 400)
                    hub.delay_ms = max(MIN_DELAY_MS, min(MAX_DELAY_MS, d))
                    log(f"room delay set to {hub.delay_ms} ms")
                if "locked" in body:
                    hub.locked = bool(body["locked"])
                    log("room locked: new listeners can't join" if hub.locked
                        else "room unlocked: anyone on the network can join")
                return self._json({"ok": True, "delayMs": hub.delay_ms, "locked": hub.locked})
            if action == "calibrate":
                cal = hub.start_calibration()
                if not cal:
                    return self._json({"error": "A test is already running."}, 409)
                log("sync test started")
                return self._json({"ok": True})
            if action == "calibrate/cancel":
                hub.cancel_calibration()
                return self._json({"ok": True})
            return self._json({"error": "unknown action"}, 404)

        def _status(self):
            base = {"room": room["name"], "url": room["url"], "urls": room["urls"],
                    "mode": room["mode"], "rate": hub.rate, "channels": hub.channels,
                    "delayMs": hub.delay_ms, "locked": hub.locked,
                    "isAdmin": self._is_admin()}
            if not base["isAdmin"]:
                # Guests don't get the guest list (names and IP addresses).
                with hub.lock:
                    base["listenerCount"] = hub._count()
                return base
            return dict(hub.status(), **base)

        def _refuse(self, reason):
            self._json({"reason": reason}, 403)

        def _stream(self, qs):
            name = (qs.get("name", [""])[0]).strip()[:40]
            addr = self.client_address[0]
            dev = qs.get("id", [""])[0]
            if not DEVICE_ID_RE.match(dev):
                dev = "ip-" + addr.replace(".", "-").replace(":", "-")
            refused = hub.admit(dev, addr, explicit=qs.get("join", [""])[0] == "1")
            if refused:
                return self._refuse(refused)
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Rate", str(hub.rate))
            self.send_header("X-Channels", str(hub.channels))
            self.send_header("X-Chunk-Bytes", str(hub.chunk_bytes))
            self.send_header("X-Header-Bytes", str(FRAME_HEADER.size))
            self.send_header("Connection", "close")   # body runs until we hang up
            self.end_headers()
            self.close_connection = True
            lid, entry = hub.add(dev, name, addr)
            q = entry["q"]
            try:
                while not hub.stopping.is_set() and not entry["close"]:
                    try:
                        frame = q.get(timeout=1)
                    except queue.Empty:
                        continue
                    if frame is not None and not entry["close"]:
                        self.wfile.write(frame)
                reason = entry["close"] or "ended"
                # Tell the listener why the stream ends so it doesn't just reconnect.
                self.wfile.write(FRAME_HEADER.pack(CONTROL_SEQ, CLOSE_CODES[reason], now_ms())
                                 + bytes(hub.chunk_bytes))
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                hub.remove(lid)

    return Handler


VIRTUAL_IFACE_PREFIXES = ("lo", "docker", "br-", "veth", "virbr", "tun", "tap", "wg",
                          "tailscale", "zt", "vmnet", "vboxnet")


def lan_ips():
    """All IPv4 addresses phones could reach us on, best guess first.

    Can't rely on the default route alone: when this PC *is* the hotspot there
    is often no default route at all, and the hotspot address (e.g. 10.42.0.1)
    is the one guests need.
    """
    found = []
    try:
        out = subprocess.run(["ip", "-4", "-o", "addr", "show", "up"],
                             capture_output=True, text=True, timeout=3).stdout
        for line in out.splitlines():
            parts = line.split()
            iface, ip = parts[1], parts[3].split("/")[0]
            if not iface.startswith(VIRTUAL_IFACE_PREFIXES):
                found.append(ip)
    except Exception:
        pass

    primary = None
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))   # no packet is sent; just picks the LAN iface
        primary = s.getsockname()[0]
    except OSError:
        pass
    finally:
        s.close()

    ordered = ([primary] if primary in found else []) + [ip for ip in found if ip != primary]
    if not ordered and primary and not primary.startswith("127."):
        ordered = [primary]
    return ordered or ["127.0.0.1"]


def firewall_hint(port):
    """Return a command that opens the port, if a local firewall probably blocks it.

    Rules themselves need root to read, so this only detects "a firewall that
    drops incoming traffic by default is on".
    """
    try:
        if "ENABLED=yes" in Path("/etc/ufw/ufw.conf").read_text():
            policy = Path("/etc/default/ufw").read_text()
            if 'DEFAULT_INPUT_POLICY="ACCEPT"' not in policy:
                return "ufw", f"sudo ufw allow {port}/tcp"
    except OSError:
        pass
    try:
        active = subprocess.run(["systemctl", "is-active", "firewalld"],
                                capture_output=True, text=True, timeout=3).stdout.strip()
        if active == "active":
            return "firewalld", f"sudo firewall-cmd --add-port={port}/tcp"
    except Exception:
        pass
    return None


def print_qr(url):
    if shutil.which("qrencode"):
        subprocess.run(["qrencode", "-t", "ansiutf8", "-m", "1", url])
        return
    try:
        import qrcode  # optional
        qr = qrcode.QRCode(border=1)
        qr.add_data(url)
        qr.print_ascii(invert=True)
    except ImportError:
        pass


def main():
    p = argparse.ArgumentParser(description="Stream this PC's audio to phones on your Wi-Fi.")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--mode", choices=["virtual", "mirror"], default="virtual",
                   help="virtual (default): create an 'Audio Party' output so PC speakers "
                        "stay silent. mirror: copy whatever plays on the speakers.")
    p.add_argument("--name", default=f"{socket.gethostname()}'s party", help="room name")
    p.add_argument("--rate", type=int, default=48000)
    p.add_argument("--channels", type=int, default=2, choices=[1, 2])
    p.add_argument("--delay", type=int, default=DEFAULT_DELAY_MS,
                   help=f"room delay in ms from capture to listeners' ears "
                        f"(default {DEFAULT_DELAY_MS}; change it live in the host panel)")
    p.add_argument("--cmd", help="custom capture command writing raw s16le PCM to stdout")
    args = p.parse_args()

    if not (DIST_DIR / "index.html").is_file():
        sys.exit("The web app isn't built yet. Run once:\n"
                 f"    cd {WEB_DIR} && npm install && npm run build")

    hub = Hub(args.rate, args.channels, max(MIN_DELAY_MS, min(MAX_DELAY_MS, args.delay)))
    ips = lan_ips()
    urls = [f"http://{ip}:{args.port}/" for ip in ips]
    url = urls[0]
    room = {"name": args.name, "url": url, "urls": urls, "ips": ips, "mode": args.mode}

    capture = Capture(hub, args)
    server = ThreadingHTTPServer(("0.0.0.0", args.port), make_handler(hub, room))
    server.daemon_threads = True

    def shutdown(*_):
        hub.end_all()
        time.sleep(0.3)              # let streams tell listeners the party ended
        hub.stopping.set()
        capture.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    capture.start()
    kbps = args.rate * args.channels * 16 // 1000
    print()
    log(f"room       : {args.name}")
    log(f"mode       : {args.mode}")
    log(f"join at    : {url}   (same Wi-Fi / hotspot)")
    for other in urls[1:]:
        log(f"        or : {other}   (if guests are on a different network of this PC)")
    log(f"host panel : http://localhost:{args.port}/host   (QR code, guest list, sync test)")
    log(f"room delay : {hub.delay_ms} ms — set your video player's audio delay to "
        f"-{hub.delay_ms} ms for lip sync")
    log(f"bandwidth  : ~{kbps} kbit/s per listener")
    fw = firewall_hint(args.port)
    if fw:
        print()
        log(f"⚠  {fw[0]} firewall is ON and blocks incoming connections by default.")
        log(f"   If guests can't load the page, allow the port once with:")
        log(f"       {fw[1]}")
        print()
    print_qr(url)
    log("Ctrl+C to end the party.\n")
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        hub.stopping.set()
        capture.stop()
        log("party's over.")


if __name__ == "__main__":
    main()
