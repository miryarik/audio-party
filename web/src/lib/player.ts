// Listener audio engine.
//
// Every chunk from the host carries t, the host-clock time of its first sample.
// We play it so that it reaches the listener's ears at  t + roomDelay  on the
// host clock. All listeners do the same, so they play in step with each other.
//
//   host clock  ──(clock sync over /api/time)──▶  performance.now()
//   performance.now()  ──(getOutputTimestamp)──▶  AudioContext time at the speaker
//
// Chunks are scheduled back to back. A small playback-rate nudge (±0.6%,
// inaudible) keeps them on target as the clocks drift. Bigger errors are
// fixed by dropping a chunk or leaving a short gap.

import type { CalibrationResult, CloseReason, ListenerReport } from "./api";
import { post } from "./api";

const CLOSE_CODES: Record<number, CloseReason> = { 1: "removed", 2: "blocked", 3: "replaced", 4: "ended" };
const CONTROL_SEQ = 0xffffffff;
const FLAG_CALIBRATION = 1;
const CAL_BEAT_MS = 500;
const CAL_BAR_MS = 2000;
const WINDOW = 150; // stats window, in chunks (~3 s)

export type Phase = "idle" | "connecting" | "syncing" | "playing" | "waiting" | "retrying" | "closed";

export interface PlayerSnapshot {
  phase: Phase;
  closeReason?: CloseReason;
  delayMs: number;
  adjustMs: number;
  outputLatencyMs: number;
  netDelayMs: number;
  jitterMs: number;
  marginMs: number;
  syncErrorMs: number;
  clockErrorMs: number;
  late: number;
  underruns: number;
  resyncs: number;
  kbps: number;
  calibrating: boolean;
  calProgress: number; // 0..1
  lastCal: CalibrationResult | null;
}

/** Sorted-copy percentile; fine for 150 samples. */
function pct(values: number[], p: number) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)))];
}
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

class Ring {
  private v: number[] = [];
  constructor(private size = WINDOW) {}
  push(x: number) {
    this.v.push(x);
    if (this.v.length > this.size) this.v.shift();
  }
  get values() {
    return this.v;
  }
  clear() {
    this.v = [];
  }
}

/** Estimates  hostTime − performance.now()  from round trips to /api/time. */
class ClockSync {
  offset = 0;
  errorMs = 0;
  ready = false;
  private timer = 0;
  private stopped = false;

  async start() {
    this.stopped = false;
    await this.round(10);
    const loop = async () => {
      if (this.stopped) return;
      await this.round(5).catch(() => {});
      this.timer = window.setTimeout(loop, 10_000);
    };
    this.timer = window.setTimeout(loop, 10_000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async round(n: number) {
    let best: { rtt: number; off: number } | null = null;
    for (let i = 0; i < n && !this.stopped; i++) {
      const t0 = performance.now();
      const r = await fetch("/api/time", { cache: "no-store" });
      const { t } = (await r.json()) as { t: number };
      const t1 = performance.now();
      const s = { rtt: t1 - t0, off: t - (t0 + t1) / 2 };
      if (!best || s.rtt < best.rtt) best = s;
    }
    if (!best) return;
    if (!this.ready || Math.abs(best.off - this.offset) > 50) {
      this.offset = best.off;
    } else {
      // Drift is tiny; move halfway so one noisy round can't jolt playback.
      this.offset += (best.off - this.offset) * 0.5;
    }
    this.errorMs = best.rtt / 2;
    this.ready = true;
  }
}

interface CalAccumulator {
  calId: number | null;
  chunks: number;
  late0: number;
  underruns0: number;
  resyncs0: number;
  gaps0: number;
  margins: number[];
  nets: number[];
  errs: number[];
}

export interface PlayerOptions {
  dev: string;
  name: string;
  volume: number; // 0..2
  adjustMs: number;
  delayMs: number;
}

export class Player {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private abort: AbortController | null = null;
  private clock = new ClockSync();
  private running = false;
  private listeners = new Set<() => void>();
  private snap: PlayerSnapshot;
  private timers: number[] = [];

  // scheduling
  private nextTime = 0;
  private started = false;
  private errEma = 0;
  private mapOffset: number | null = null; // ctx seconds − performance.now()/1000, at the speaker
  private lastSeq = -1;

  // stats
  private nets = new Ring();
  private margins = new Ring();
  private errs = new Ring();
  private late = 0;
  private underruns = 0;
  private resyncs = 0;
  private gaps = 0;
  private bytes = 0;
  private kbps = 0;
  private lastFrameAt = 0;

  // calibration
  private calInfo: { id: number; start: number; end: number } | null = null;
  private calAcc: CalAccumulator | null = null;
  private pendingCal: CalibrationResult | null = null;
  private tickHandlers = new Set<(accent: boolean) => void>();

  constructor(private opts: PlayerOptions) {
    this.snap = this.buildSnapshot("idle");
  }

  // ---- public API --------------------------------------------------------- //
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.snap;

  /** Called (in sync with the audio) on each calibration tick. */
  onTick(fn: (accent: boolean) => void) {
    this.tickHandlers.add(fn);
    return () => {
      this.tickHandlers.delete(fn);
    };
  }

  /** Must be called from a user gesture (tap) so audio may start. */
  async start() {
    if (this.running) return;
    this.running = true;
    try {
      (navigator as unknown as { audioSession?: { type: string } }).audioSession!.type = "playback";
    } catch {
      /* iOS only */
    }
    try {
      this.ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    } catch {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
    }
    await this.ctx.resume();
    this.gain = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.gain.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    this.setVolume(this.opts.volume);
    this.late = this.underruns = this.resyncs = this.gaps = 0;

    this.timers.push(window.setInterval(() => this.everySecond(), 1000));
    this.timers.push(window.setInterval(() => this.emit(), 250));
    document.addEventListener("visibilitychange", this.onVisible);
    this.setPhase("connecting");
    this.loop();
  }

  stop() {
    this.running = false;
    this.abort?.abort();
    this.clock.stop();
    this.timers.forEach(clearInterval);
    this.timers = [];
    document.removeEventListener("visibilitychange", this.onVisible);
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.setPhase("idle");
  }

  setVolume(v: number) {
    this.opts.volume = v;
    if (this.gain && this.ctx) this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setAdjust(ms: number) {
    this.opts.adjustMs = ms;
    this.emit();
  }

  /** Current output level 0..1 for the meter. */
  level() {
    if (!this.analyser) return 0;
    const data = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    return Math.min(1, Math.sqrt(sum / data.length) * 3);
  }

  // ---- connection --------------------------------------------------------- //
  private onVisible = () => {
    if (document.visibilityState === "visible" && this.ctx?.state !== "running") this.ctx?.resume();
  };

  private async loop() {
    let firstAttempt = true;
    while (this.running) {
      this.abort = new AbortController();
      try {
        if (!this.clock.ready) {
          this.setPhase("syncing");
          await this.clock.start();
        }
        this.setPhase("connecting");
        const q = new URLSearchParams({ name: this.opts.name, id: this.opts.dev });
        if (firstAttempt) q.set("join", "1"); // the user tapped Join; later tries are auto-reconnects
        firstAttempt = false;
        const res = await fetch("/stream?" + q, { cache: "no-store", signal: this.abort.signal });
        if (res.status === 403) {
          const { reason } = await res.json().catch(() => ({ reason: "removed" }));
          return this.close(reason as CloseReason);
        }
        if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
        const rate = +(res.headers.get("X-Rate") || 48000);
        const channels = +(res.headers.get("X-Channels") || 2);
        const chunkBytes = +(res.headers.get("X-Chunk-Bytes") || (rate / 50) * channels * 2);
        const headerBytes = +(res.headers.get("X-Header-Bytes") || 16);

        this.resetSchedule();
        this.setPhase("playing");

        const frame = new Uint8Array(headerBytes + chunkBytes);
        const view = new DataView(frame.buffer);
        let fill = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          this.bytes += value.length;
          this.lastFrameAt = performance.now();
          let off = 0;
          while (off < value.length) {
            const n = Math.min(frame.length - fill, value.length - off);
            frame.set(value.subarray(off, off + n), fill);
            fill += n;
            off += n;
            if (fill < frame.length) continue;
            fill = 0;
            const seq = view.getUint32(0, true);
            const flags = view.getUint32(4, true);
            if (seq === CONTROL_SEQ) {
              reader.cancel().catch(() => {});
              return this.close(CLOSE_CODES[flags] || "ended");
            }
            const t = view.getFloat64(8, true);
            this.onFrame(seq, flags, t, new Int16Array(frame.buffer, headerBytes, chunkBytes / 2), rate, channels);
          }
        }
      } catch {
        if (!this.running) return;
      }
      if (!this.running) return;
      this.setPhase("retrying");
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  private close(reason: CloseReason) {
    this.stop();
    this.snap = { ...this.buildSnapshot("closed"), closeReason: reason };
    this.listeners.forEach((fn) => fn());
  }

  private resetSchedule() {
    this.nextTime = 0;
    this.started = false;
    this.errEma = 0;
    this.lastSeq = -1;
    this.mapOffset = null;
  }

  // ---- clocks ------------------------------------------------------------- //
  /** Refresh the mapping from performance.now() to "AudioContext time at the speaker". */
  private updateMapping() {
    const ctx = this.ctx!;
    const perf = performance.now();
    const outLat = ctx.outputLatency || ctx.baseLatency || 0;
    const fallback = ctx.currentTime - perf / 1000 - outLat;
    let m = fallback;
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.performanceTime && ts.contextTime) {
      const precise = ts.contextTime - ts.performanceTime / 1000;
      if (Math.abs(precise - fallback) < 0.5) m = precise;
    }
    if (this.mapOffset === null || Math.abs(m - this.mapOffset) > 0.05) this.mapOffset = m;
    else this.mapOffset += (m - this.mapOffset) * 0.05;
  }

  private outputLatencyMs() {
    if (!this.ctx || this.mapOffset === null) return 0;
    return Math.max(0, (this.ctx.currentTime - (performance.now() / 1000 + this.mapOffset)) * 1000);
  }

  // ---- playback ----------------------------------------------------------- //
  private onFrame(seq: number, flags: number, t: number, pcm: Int16Array, rate: number, channels: number) {
    const ctx = this.ctx;
    if (!ctx || !this.gain) return;
    const perfNow = performance.now();
    const net = perfNow + this.clock.offset - t;
    this.nets.push(net);
    if (this.lastSeq >= 0 && seq > this.lastSeq + 1) this.gaps += seq - this.lastSeq - 1;
    this.lastSeq = seq;

    // Calibration bookkeeping.
    const isCal = (flags & FLAG_CALIBRATION) !== 0;
    if (isCal && !this.calAcc) this.beginCal();
    if (!isCal && this.calAcc) this.finishCal();

    this.updateMapping();
    const heardAtPerf = t - this.clock.offset + this.currentDelay() - this.opts.adjustMs;
    const target = heardAtPerf / 1000 + this.mapOffset!;
    const now = ctx.currentTime;
    const margin = target - now;
    this.margins.push(margin * 1000);
    if (isCal && this.calAcc) {
      this.calAcc.chunks++;
      this.calAcc.margins.push(margin * 1000);
      this.calAcc.nets.push(net);
    }

    if (margin < 0.003) {
      // Arrived after its play time: the room delay is too short for this network.
      this.late++;
      return;
    }

    if (this.nextTime < now + 0.003) {
      if (this.started) this.underruns++;
      this.nextTime = target;
      this.errEma = 0;
      this.started = true;
    }

    let err = this.nextTime - target; // > 0: we'd play it late
    if (err > 0.035) {
      // Running behind (e.g. the room delay was lowered): skip this chunk.
      this.resyncs++;
      return;
    }
    if (err < -0.035) {
      // Running ahead (e.g. the room delay was raised): leave a short gap.
      this.resyncs++;
      this.nextTime = target;
      this.errEma = 0;
      err = 0;
    }
    this.errEma += (err - this.errEma) * 0.1;
    const playbackRate = 1 + clamp(this.errEma * 0.6, -0.006, 0.006);

    const frames = pcm.length / channels;
    const buf = ctx.createBuffer(channels, frames, rate);
    for (let c = 0; c < channels; c++) {
      const out = buf.getChannelData(c);
      for (let i = 0, j = c; i < frames; i++, j += channels) out[i] = pcm[j] / 32768;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = playbackRate;
    src.connect(this.gain);
    src.start(this.nextTime);
    this.nextTime += buf.duration / playbackRate;

    this.errs.push(Math.abs(err) * 1000);
    if (isCal && this.calAcc) {
      this.calAcc.errs.push(err * 1000);
      this.scheduleTickFlash(t, heardAtPerf);
    }
  }

  private currentDelay() {
    return this.opts.delayMs;
  }

  private scheduleTickFlash(t: number, heardAtPerf: number) {
    const cal = this.calInfo;
    if (!cal || !this.tickHandlers.size) return;
    const pos = t - cal.start;
    const inBeat = ((pos % CAL_BEAT_MS) + CAL_BEAT_MS) % CAL_BEAT_MS;
    if (inBeat >= 20) return; // only the chunk that starts a tick
    const accent = ((pos % CAL_BAR_MS) + CAL_BAR_MS) % CAL_BAR_MS < 20;
    const wait = heardAtPerf - performance.now();
    window.setTimeout(() => this.tickHandlers.forEach((fn) => fn(accent)), Math.max(0, wait));
  }

  // ---- calibration -------------------------------------------------------- //
  private beginCal() {
    this.calAcc = {
      calId: this.calInfo?.id ?? null,
      chunks: 0,
      late0: this.late,
      underruns0: this.underruns,
      resyncs0: this.resyncs,
      gaps0: this.gaps,
      margins: [],
      nets: [],
      errs: [],
    };
    this.emit();
  }

  private finishCal() {
    const a = this.calAcc;
    this.calAcc = null;
    if (!a) return;
    const calId = a.calId ?? this.calInfo?.id;
    if (calId == null) return;
    const expected = this.calInfo ? Math.round((this.calInfo.end - this.calInfo.start) / 20) : a.chunks;
    // Skip the first second: playback may still be settling after a change.
    const errs = a.errs.slice(50);
    const absErrs = errs.map(Math.abs);
    const result: CalibrationResult = {
      calId,
      chunks: a.chunks,
      expectedChunks: expected,
      late: this.late - a.late0,
      underruns: this.underruns - a.underruns0,
      resyncs: this.resyncs - a.resyncs0,
      gaps: this.gaps - a.gaps0,
      minMarginMs: round1(a.margins.length ? Math.min(...a.margins) : 0),
      netDelayMs: round1(pct(a.nets, 0.5)),
      netDelayMaxMs: round1(a.nets.length ? Math.max(...a.nets) : 0),
      jitterMs: round1(pct(a.nets, 0.95) - pct(a.nets, 0.05)),
      syncErrorMs: round1(mean(absErrs)),
      syncErrorMaxMs: round1(absErrs.length ? Math.max(...absErrs) : 0),
      clockErrorMs: round1(this.clock.errorMs),
      outputLatencyMs: round1(this.outputLatencyMs()),
      adjustMs: this.opts.adjustMs,
      delayMs: this.opts.delayMs,
    };
    this.pendingCal = result;
    this.snap = { ...this.snap, lastCal: result };
    this.emit();
  }

  // ---- reporting ---------------------------------------------------------- //
  private async everySecond() {
    if (!this.ctx) return;
    this.kbps = Math.round((this.bytes * 8) / 1000);
    this.bytes = 0;
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    if (this.snap.phase === "playing" && performance.now() - this.lastFrameAt > 2500) this.setPhase("waiting");
    else if (this.snap.phase === "waiting" && performance.now() - this.lastFrameAt < 1000) this.setPhase("playing");

    // A test can end with no more frames arriving (e.g. host went quiet).
    if (this.calAcc && this.calInfo && this.clock.ready) {
      const hostNow = performance.now() + this.clock.offset;
      if (hostNow > this.calInfo.end + 1500) this.finishCal();
    }

    const s = this.buildSnapshot(this.snap.phase);
    const report: ListenerReport = {
      dev: this.opts.dev,
      name: this.opts.name,
      state: s.phase === "playing" ? "playing" : s.phase === "syncing" ? "syncing" : s.phase === "waiting" ? "waiting" : "connecting",
      delayMs: s.delayMs,
      adjustMs: s.adjustMs,
      outputLatencyMs: s.outputLatencyMs,
      netDelayMs: s.netDelayMs,
      jitterMs: s.jitterMs,
      marginMs: s.marginMs,
      syncErrorMs: s.syncErrorMs,
      clockErrorMs: s.clockErrorMs,
      late: s.late,
      underruns: s.underruns,
      resyncs: s.resyncs,
      kbps: s.kbps,
      calResult: this.pendingCal,
    };
    try {
      const reply = await post<{
        delayMs: number;
        cal?: { id: number; start: number; end: number; acked: boolean };
      }>("/api/report", report);
      if (reply.delayMs && reply.delayMs !== this.opts.delayMs) {
        this.opts.delayMs = reply.delayMs;
      }
      if (reply.cal) {
        const fresh = !this.calInfo || this.calInfo.id !== reply.cal.id;
        this.calInfo = { id: reply.cal.id, start: reply.cal.start, end: reply.cal.end };
        if (fresh && this.calAcc && this.calAcc.calId == null) this.calAcc.calId = reply.cal.id;
        if (reply.cal.acked && this.pendingCal?.calId === reply.cal.id) this.pendingCal = null;
      }
    } catch {
      /* host unreachable; the stream loop handles reconnecting */
    }
  }

  private setPhase(phase: Phase) {
    if (this.snap.phase === phase) return;
    this.snap = { ...this.snap, phase };
    this.listeners.forEach((fn) => fn());
  }

  private emit() {
    this.snap = this.buildSnapshot(this.snap?.phase ?? "idle");
    this.listeners.forEach((fn) => fn());
  }

  private buildSnapshot(phase: Phase): PlayerSnapshot {
    const nets = this.nets?.values ?? [];
    const cal = this.calInfo;
    let calProgress = 0;
    if (this.calAcc && cal) {
      const hostNow = performance.now() + this.clock.offset - this.opts.delayMs;
      calProgress = clamp((hostNow - cal.start) / (cal.end - cal.start), 0, 1);
    }
    return {
      phase,
      delayMs: this.opts.delayMs,
      adjustMs: this.opts.adjustMs,
      outputLatencyMs: Math.round(this.outputLatencyMs?.() ?? 0),
      netDelayMs: Math.round(pct(nets, 0.5)),
      jitterMs: Math.round(pct(nets, 0.95) - pct(nets, 0.05)),
      marginMs: Math.round(this.margins?.values.length ? Math.min(...this.margins.values) : 0),
      syncErrorMs: round1(mean(this.errs?.values ?? [])),
      clockErrorMs: round1(this.clock?.errorMs ?? 0),
      late: this.late ?? 0,
      underruns: this.underruns ?? 0,
      resyncs: this.resyncs ?? 0,
      kbps: this.kbps ?? 0,
      calibrating: !!this.calAcc,
      calProgress,
      lastCal: this.snap?.lastCal ?? null,
    };
  }
}

/** A stable random id for this browser, so the host can remove/block a device. */
export function deviceId() {
  const KEY = "ap.dev";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing && /^[A-Za-z0-9_-]{6,64}$/.test(existing)) return existing;
  } catch {
    /* private mode */
  }
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const id = Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 20);
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* ignore */
  }
  return id;
}
