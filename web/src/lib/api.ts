// Shapes of the JSON the Python host serves, plus small fetch helpers.

export type CloseReason = "removed" | "blocked" | "replaced" | "ended" | "locked";

/** Rolling playback stats a listener reports every second. */
export interface ListenerReport {
  dev: string;
  name: string;
  state: "connecting" | "syncing" | "playing" | "waiting";
  delayMs: number;          // room delay this device targets
  adjustMs: number;         // listener's own "play earlier" offset (Bluetooth)
  outputLatencyMs: number;  // what the browser says its output path adds
  netDelayMs: number;       // capture → arrival, median over the last few seconds
  jitterMs: number;         // spread of arrival delay (p95 − p5)
  marginMs: number;         // smallest headroom before a chunk's play deadline
  syncErrorMs: number;      // mean |scheduled − target| over the last few seconds
  clockErrorMs: number;     // uncertainty of the clock sync (half the best round trip)
  late: number;             // chunks that arrived after their play time
  underruns: number;        // times playback ran dry
  resyncs: number;          // hard jumps to get back on time
  kbps: number;
  calResult?: CalibrationResult | null;
}

/** What a listener measured during one sync test. */
export interface CalibrationResult {
  calId: number;
  chunks: number;           // calibration chunks received
  expectedChunks: number;
  late: number;
  underruns: number;
  resyncs: number;
  gaps: number;             // chunks the host dropped for this device
  minMarginMs: number;
  netDelayMs: number;       // median
  netDelayMaxMs: number;
  jitterMs: number;
  syncErrorMs: number;      // mean |error|
  syncErrorMaxMs: number;
  clockErrorMs: number;
  outputLatencyMs: number;
  adjustMs: number;
  delayMs: number;
  name?: string;
}

export interface CalibrationStatus {
  id: number;
  state: "pending" | "running" | "done" | "cancelled";
  delayMs: number;
  startsInMs: number;
  remainingMs: number;
  durationMs: number;
  expected: string[];
  results: Record<string, CalibrationResult>;
}

export interface Listener {
  dev: string;
  name: string;
  addr: string;
  seconds: number;
  dropped: number;
  report: ListenerReport | null;
}

export interface BlockedDevice {
  dev: string;
  name: string;
  addr: string;
  at: number;
}

export interface Status {
  room: string;
  url: string;
  urls: string[];
  mode: "virtual" | "mirror";
  rate: number;
  channels: number;
  delayMs: number;
  locked: boolean;
  isAdmin: boolean;
  listenerCount?: number;
  // host-only
  listeners?: Listener[];
  blocked?: BlockedDevice[];
  peak?: number;
  capturing?: boolean;
  audioActive?: boolean;
  calibration?: CalibrationStatus | null;
}

export async function getStatus(): Promise<Status> {
  const r = await fetch("/api/status", { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function post<T = unknown>(path: string, body: object): Promise<T> {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error || `HTTP ${r.status}`);
  return data as T;
}

export const admin = (action: string, body: object = {}) => post(`/api/admin/${action}`, body);
