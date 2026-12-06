import { useEffect, useRef, useState } from "react";

/** App mark: headphones on an accent tile. */
export function Logo({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path d="M9 18v-2a7 7 0 0 1 14 0v2" fill="none" stroke="var(--accent-foreground)" strokeWidth="2.4" strokeLinecap="round" />
      <rect x="7" y="17" width="5" height="8" rx="2.2" fill="var(--accent-foreground)" />
      <rect x="20" y="17" width="5" height="8" rx="2.2" fill="var(--accent-foreground)" />
    </svg>
  );
}

/** A small labelled number. */
export function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: string; tone?: "warning" | "danger" | "success" }) {
  const color = tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : tone === "success" ? "text-success" : "";
  return (
    <div className="rounded-2xl bg-default/60 px-3 py-2.5" title={hint}>
      <div className={`text-lg font-semibold tabular-nums leading-tight ${color}`}>{value}</div>
      <div className="text-xs text-muted">{label}</div>
    </div>
  );
}

/** Animated equaliser bars driven by a 0..1 level source (read every frame). */
export function LevelBars({ read, bars = 24, className = "" }: { read: () => number; bars?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const seeds = Array.from({ length: bars }, (_, i) => 0.55 + 0.45 * Math.abs(Math.sin(i * 1.7)));
    const tick = () => {
      const level = read();
      const t = performance.now() / 1000;
      const kids = ref.current?.children;
      if (kids) {
        for (let i = 0; i < kids.length; i++) {
          const wobble = 0.65 + 0.35 * Math.sin(t * (5 + (i % 5)) + i);
          const h = Math.max(0.06, Math.min(1, level * seeds[i] * wobble * 1.6));
          (kids[i] as HTMLElement).style.transform = `scaleY(${h})`;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [read, bars]);
  return (
    <div ref={ref} className={`flex h-16 items-end gap-[3px] ${className}`} aria-hidden="true">
      {Array.from({ length: bars }, (_, i) => (
        <span key={i} className="eq-bar h-full flex-1 rounded-full bg-accent" style={{ transform: "scaleY(0.06)" }} />
      ))}
    </div>
  );
}

export const ms = (v: number | null | undefined) => (v == null || !isFinite(v) ? "–" : `${Math.round(v)} ms`);

export function duration(s: number) {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase();
}

/** Poll a function every `ms`, returning the latest value and error. */
export function usePoll<T>(fn: () => Promise<T>, everyMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const run = async () => {
      try {
        const v = await fnRef.current();
        if (alive) {
          setData(v);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e as Error);
      }
      if (alive) timer = window.setTimeout(run, everyMs);
    };
    run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [everyMs, nonce]);
  return { data, error, refresh: () => setNonce((n) => n + 1) };
}

export function store(key: string, fallback: string): [string, (v: string) => void] {
  let v = fallback;
  try {
    v = localStorage.getItem(key) ?? fallback;
  } catch {
    /* ignore */
  }
  return [
    v,
    (next: string) => {
      try {
        localStorage.setItem(key, next);
      } catch {
        /* ignore */
      }
    },
  ];
}
