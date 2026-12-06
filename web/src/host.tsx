import "./styles.css";

import {
  Ban,
  CircleCheckFill,
  Copy,
  CopyCheck,
  Headphones,
  Lock,
  LockOpen,
  PersonXmark,
  Persons,
  Play,
  Stopwatch,
  TriangleExclamationFill,
  Xmark,
} from "@gravity-ui/icons";
import {
  Alert,
  AlertDialog,
  Avatar,
  Button,
  Card,
  Chip,
  Description,
  Disclosure,
  Kbd,
  Label,
  Meter,
  ProgressBar,
  Separator,
  Slider,
  Switch,
  Toast,
  Tooltip,
  toast,
} from "@heroui/react";
import QRCode from "qrcode";
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

import { Logo, Stat, duration, initials, ms, usePoll } from "./components/ui";
import type { CalibrationResult, CalibrationStatus, Listener, Status } from "./lib/api";
import { admin, getStatus } from "./lib/api";

const errorToast = (e: unknown) => toast.danger("That didn't work", { description: (e as Error).message });

function App() {
  const { data: s, error, refresh } = usePoll(getStatus, 1000);

  return (
    <div className="hero-glow min-h-dvh">
      <Toast.Provider placement="top" />
      <main className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
        <header className="flex flex-wrap items-center gap-4">
          <Logo size={48} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium tracking-wider text-muted uppercase">Audio Party · Host</div>
            <h1 className="truncate text-2xl leading-tight font-semibold sm:text-3xl">{s?.room ?? "Connecting…"}</h1>
          </div>
          {s && <AudioChip s={s} />}
        </header>

        {error && !s && (
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Can't reach Audio Party</Alert.Title>
              <Alert.Description>Is audio_party.py still running?</Alert.Description>
            </Alert.Content>
          </Alert>
        )}

        {s && !s.isAdmin && (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>View only</Alert.Title>
              <Alert.Description>
                Host controls work only on the PC running Audio Party. Open <b>http://localhost:{new URL(s.url).port}/host</b>{" "}
                there.
              </Alert.Description>
            </Alert.Content>
          </Alert>
        )}

        {s && (
          <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
            <div className="flex flex-col gap-6">
              <InviteCard s={s} refresh={refresh} />
            </div>
            <div className="flex flex-col gap-6">
              {s.isAdmin && <ListenersCard s={s} refresh={refresh} />}
              {s.isAdmin && <SyncCard s={s} refresh={refresh} />}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

// --------------------------------------------------------------------------- //
// Header: is audio flowing?
// --------------------------------------------------------------------------- //
function AudioChip({ s }: { s: Status }) {
  if (!s.isAdmin) return null;
  const label = !s.capturing ? "Capture stopped" : s.audioActive ? "Sending sound" : "Silence";
  const color = !s.capturing ? "danger" : s.audioActive ? "success" : "default";
  return (
    <div className="flex items-center gap-3">
      <Meter aria-label="Audio level" value={Math.min(100, (s.peak ?? 0) * 120)} size="sm" className="w-28" color="accent">
        <Meter.Track>
          <Meter.Fill />
        </Meter.Track>
      </Meter>
      <Chip color={color} variant="soft">
        {s.audioActive && <span className="live-dot size-1.5 rounded-full bg-success" />}
        <Chip.Label>{label}</Chip.Label>
      </Chip>
    </div>
  );
}

// --------------------------------------------------------------------------- //
// Invite: QR, URL, lock
// --------------------------------------------------------------------------- //
function InviteCard({ s, refresh }: { s: Status; refresh: () => void }) {
  const [svg, setSvg] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    QRCode.toString(s.url, { type: "svg", margin: 1, errorCorrectionLevel: "M" }).then(setSvg).catch(() => setSvg(""));
  }, [s.url]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(s.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard needs a secure context; the URL is visible anyway */
    }
  };

  const setLocked = async (locked: boolean) => {
    try {
      await admin("settings", { locked });
      refresh();
      toast(locked ? "Party closed to new listeners" : "Anyone on the network can join", {
        description: locked ? "People already listening can stay and reconnect." : undefined,
      });
    } catch (e) {
      errorToast(e);
    }
  };

  const port = new URL(s.url).port || "80";
  return (
    <Card className="gap-5 p-5">
      <Card.Header>
        <Card.Title className="text-lg font-semibold">Invite people</Card.Title>
        <Card.Description>Scan with a phone camera. Phones must be on the same Wi-Fi or this PC's hotspot.</Card.Description>
      </Card.Header>
      <div className="mx-auto w-full max-w-[280px] rounded-2xl bg-white p-3 shadow-sm">
        {svg ? (
          <div className="[&_svg]:h-auto [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />
        ) : (
          <div className="grid aspect-square place-items-center text-sm text-neutral-500">QR unavailable</div>
        )}
      </div>
      <div className="flex items-center gap-2 rounded-2xl bg-default/60 py-1.5 pr-1.5 pl-4">
        <code className="min-w-0 flex-1 truncate font-mono text-[15px] font-semibold">{s.url}</code>
        <Tooltip delay={200}>
          <Button isIconOnly size="sm" variant="tertiary" aria-label="Copy link" onPress={copy}>
            {copied ? <CopyCheck /> : <Copy />}
          </Button>
          <Tooltip.Content>{copied ? "Copied" : "Copy link"}</Tooltip.Content>
        </Tooltip>
      </div>
      {s.urls.length > 1 && (
        <p className="-mt-2 text-xs text-muted">
          Also reachable at {s.urls.slice(1).map((u, i) => (
            <span key={u}>
              {i > 0 && " · "}
              <code className="font-mono">{u}</code>
            </span>
          ))}
        </p>
      )}

      {s.isAdmin && (
        <>
          <Separator />
          <Switch isSelected={!s.locked} onChange={(open) => setLocked(!open)}>
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb>
                  <Switch.Icon>{s.locked ? <Lock /> : <LockOpen />}</Switch.Icon>
                </Switch.Thumb>
              </Switch.Control>
              <Label>Let new people join</Label>
            </Switch.Content>
            <Description>Turn off once everyone's in. Current listeners can still reconnect.</Description>
          </Switch>
        </>
      )}

      <Disclosure>
        <Disclosure.Heading>
          <Button slot="trigger" variant="ghost" size="sm" className="w-full justify-between px-0 text-muted">
            Guests can't open the page?
            <Disclosure.Indicator />
          </Button>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="flex flex-col gap-2 text-sm text-muted">
            <p>
              The PC's firewall is the usual cause. Allow the port once:{" "}
              <code className="rounded bg-default px-1.5 py-0.5 font-mono text-foreground">sudo ufw allow {port}/tcp</code>
            </p>
            <p>Guest or office Wi-Fi often blocks devices from seeing each other. Use a hotspot instead.</p>
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}

// --------------------------------------------------------------------------- //
// Listeners: who's in, how they're doing, remove/block
// --------------------------------------------------------------------------- //
type Health = { label: string; color: "success" | "warning" | "danger" | "default"; detail?: string };

function health(l: Listener): Health {
  const r = l.report;
  if (!r) return { label: "Connecting", color: "default" };
  if (r.state === "syncing" || r.state === "connecting") return { label: "Connecting", color: "default" };
  if (r.state === "waiting") return { label: "No audio", color: "warning", detail: "Not receiving anything right now" };
  if (r.marginMs < 10) return { label: "Lagging", color: "danger", detail: "Audio arrives too late: raise the room delay" };
  if (r.marginMs < 30) return { label: "Tight buffer", color: "warning", detail: "Close to dropping out" };
  if (r.syncErrorMs > 10) return { label: "Drifting", color: "warning", detail: "Timing is unsteady" };
  return { label: "In sync", color: "success" };
}

function ListenersCard({ s, refresh }: { s: Status; refresh: () => void }) {
  const [confirm, setConfirm] = useState<Listener | null>(null);
  const listeners = s.listeners ?? [];
  const blocked = s.blocked ?? [];

  const remove = async (l: Listener) => {
    try {
      await admin("remove", { dev: l.dev });
      refresh();
      toast(`Removed ${l.name || "listener"}`, { description: "They can rejoin. Block them to keep them out." });
    } catch (e) {
      errorToast(e);
    }
  };
  const block = async (l: Listener) => {
    try {
      await admin("block", { dev: l.dev });
      refresh();
      toast.success(`Blocked ${l.name || "listener"}`, { description: "This device can't rejoin until you unblock it." });
    } catch (e) {
      errorToast(e);
    }
  };
  const unblock = async (dev: string, name: string) => {
    try {
      await admin("unblock", { dev });
      refresh();
      toast(`Unblocked ${name || "device"}`);
    } catch (e) {
      errorToast(e);
    }
  };

  return (
    <Card className="gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <Card.Header>
          <Card.Title className="flex items-center gap-2 text-lg font-semibold">
            Listening now
            <Chip size="sm" variant="soft" color={listeners.length ? "accent" : "default"}>
              <Chip.Label>{listeners.length}</Chip.Label>
            </Chip>
          </Card.Title>
          <Card.Description>Remove someone to disconnect them. Block to keep them out.</Card.Description>
        </Card.Header>
        {s.locked && (
          <Chip color="warning" variant="soft" size="sm">
            <Lock width={12} />
            <Chip.Label>Closed</Chip.Label>
          </Chip>
        )}
      </div>

      {listeners.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-separator px-6 py-10 text-center">
          <div className="grid size-12 place-items-center rounded-full bg-accent/10 text-accent">
            <Persons className="size-6" />
          </div>
          <div className="font-medium">No one's listening yet</div>
          <p className="max-w-xs text-sm text-muted">Share the QR code. People show up here as soon as they tap Join.</p>
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-separator">
          {listeners.map((l) => (
            <ListenerRow key={l.dev} l={l} onRemove={() => remove(l)} onBlock={() => setConfirm(l)} />
          ))}
        </ul>
      )}

      {blocked.length > 0 && (
        <Disclosure>
          <Disclosure.Heading>
            <Button slot="trigger" variant="ghost" size="sm" className="w-full justify-between px-0 text-muted">
              Blocked devices ({blocked.length})
              <Disclosure.Indicator />
            </Button>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body>
              <ul className="flex flex-col gap-2">
                {blocked.map((b) => (
                  <li key={b.dev} className="flex items-center gap-3 rounded-xl bg-default/50 px-3 py-2">
                    <Ban className="size-4 text-danger" />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      <b>{b.name || "Anonymous"}</b> <span className="text-muted">{b.addr}</span>
                    </span>
                    <Button size="sm" variant="tertiary" onPress={() => unblock(b.dev, b.name)}>
                      Unblock
                    </Button>
                  </li>
                ))}
              </ul>
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      )}

      <AlertDialog isOpen={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialog.Backdrop>
          <AlertDialog.Container>
            <AlertDialog.Dialog className="sm:max-w-[420px]">
              <AlertDialog.Header>
                <AlertDialog.Icon status="danger" />
                <AlertDialog.Heading>Block {confirm?.name || "this listener"}?</AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>
                  They'll be disconnected now and this device ({confirm?.addr}) can't rejoin until you unblock it under
                  "Blocked devices".
                </p>
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button slot="close" variant="tertiary">
                  Cancel
                </Button>
                <Button
                  slot="close"
                  variant="danger"
                  onPress={() => {
                    if (confirm) block(confirm);
                  }}
                >
                  <Ban />
                  Block
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
      </AlertDialog>
    </Card>
  );
}

function ListenerRow({ l, onRemove, onBlock }: { l: Listener; onRemove: () => void; onBlock: () => void }) {
  const h = health(l);
  const r = l.report;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
      <Avatar size="md" color="accent">
        <Avatar.Fallback>{l.name ? initials(l.name) : <Headphones className="size-4" />}</Avatar.Fallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium">{l.name || "Anonymous"}</span>
          <Chip size="sm" variant="soft" color={h.color}>
            <Chip.Label>{h.label}</Chip.Label>
          </Chip>
        </div>
        <div className="truncate text-xs text-muted tabular-nums">
          {l.addr} · {duration(l.seconds)}
          {r && (
            <>
              {" "}· net {ms(r.netDelayMs)} · headroom {ms(r.marginMs)}
              {r.adjustMs ? ` · BT fix ${r.adjustMs} ms` : ""}
              {r.underruns + r.late ? ` · ${r.underruns + r.late} dropouts` : ""}
            </>
          )}
          {h.detail && <span className="text-warning"> · {h.detail}</span>}
        </div>
      </div>
      <div className="flex gap-1.5">
        <Tooltip delay={200}>
          <Button size="sm" variant="tertiary" onPress={onRemove} aria-label={`Remove ${l.name || "listener"}`}>
            <PersonXmark />
            Remove
          </Button>
          <Tooltip.Content>Disconnect now. They can rejoin.</Tooltip.Content>
        </Tooltip>
        <Tooltip delay={200}>
          <Button size="sm" isIconOnly variant="danger-soft" onPress={onBlock} aria-label={`Block ${l.name || "listener"}`}>
            <Ban />
          </Button>
          <Tooltip.Content>Block this device</Tooltip.Content>
        </Tooltip>
      </div>
    </li>
  );
}

// --------------------------------------------------------------------------- //
// Sync: room delay + calibration test
// --------------------------------------------------------------------------- //
function SyncCard({ s, refresh }: { s: Status; refresh: () => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  const delay = draft ?? s.delayMs;
  const cal = s.calibration;
  const active = cal && (cal.state === "pending" || cal.state === "running");

  const applyDelay = async (d: number) => {
    try {
      await admin("settings", { delayMs: d });
      refresh();
    } catch (e) {
      errorToast(e);
    } finally {
      setDraft(null);
    }
  };

  const run = async () => {
    try {
      await admin("calibrate");
      refresh();
    } catch (e) {
      errorToast(e);
    }
  };
  const cancel = async () => {
    try {
      await admin("calibrate/cancel");
      refresh();
    } catch (e) {
      errorToast(e);
    }
  };

  return (
    <Card className="gap-5 p-5">
      <Card.Header>
        <Card.Title className="text-lg font-semibold">Sync</Card.Title>
        <Card.Description>
          Every listener plays each moment at the same time, a fixed delay after this PC. Longer delays ride out patchy
          Wi-Fi. Shorter ones mean less lag to correct.
        </Card.Description>
      </Card.Header>

      <Slider
        value={delay}
        minValue={80}
        maxValue={1500}
        step={10}
        onChange={(v) => setDraft(v as number)}
        onChangeEnd={(v) => applyDelay(v as number)}
        formatOptions={{ style: "unit", unit: "millisecond" }}
        className="w-full"
      >
        <Label>Room delay</Label>
        <Slider.Output />
        <Slider.Track>
          <Slider.Fill />
          <Slider.Thumb />
        </Slider.Track>
        <Slider.Marks>
          <Slider.Mark value={80}>80</Slider.Mark>
          <Slider.Mark value={300}>300</Slider.Mark>
          <Slider.Mark value={800}>800</Slider.Mark>
          <Slider.Mark value={1500}>1500</Slider.Mark>
        </Slider.Marks>
      </Slider>

      <div className="flex items-start gap-3 rounded-2xl bg-accent/10 p-4 text-sm">
        <Stopwatch className="mt-0.5 size-5 shrink-0 text-accent" />
        <div className="flex flex-col gap-1">
          <div>
            <b>Lip sync:</b> set your video player's audio delay to <b className="tabular-nums">−{delay} ms</b>.
          </div>
          <div className="text-muted">
            VLC: Tools → Track Synchronization → Audio track synchronization <b className="tabular-nums">−{(delay / 1000).toFixed(3)} s</b>.
            mpv: <Kbd>Ctrl</Kbd> + <Kbd>−</Kbd> lowers it 100 ms per press, or start it with{" "}
            <code className="font-mono">--audio-delay=-{(delay / 1000).toFixed(2)}</code>.
          </div>
        </div>
      </div>

      <Separator />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold">Sync test</div>
          <p className="text-sm text-muted">
            Sends 8 seconds of ticks to everyone in place of the movie, then checks timing and buffers on each device.
            Pause your movie first.
          </p>
        </div>
        {active ? (
          <Button variant="tertiary" onPress={cancel}>
            <Xmark />
            Stop test
          </Button>
        ) : (
          <Button onPress={run} isDisabled={!(s.listeners ?? []).length}>
            <Play />
            {cal ? "Run again" : "Run sync test"}
          </Button>
        )}
      </div>

      {cal && <CalibrationView cal={cal} s={s} onApply={applyDelay} />}
    </Card>
  );
}

interface Verdict {
  label: string;
  color: "success" | "warning" | "danger" | "default";
  detail: string;
}

function verdict(r: CalibrationResult | undefined): Verdict {
  if (!r) return { label: "No result", color: "default", detail: "Left, or still sending results" };
  const received = r.expectedChunks ? r.chunks / r.expectedChunks : 1;
  const dropped = r.late + r.underruns;
  if (received < 0.8)
    return { label: "Missed audio", color: "danger", detail: `Got ${Math.round(received * 100)}% of the test. Wi-Fi dropped out.` };
  if (dropped > 0)
    return { label: "Needs more delay", color: "warning", detail: `${dropped} chunk${dropped > 1 ? "s" : ""} came too late` };
  if (r.minMarginMs < 15)
    return { label: "Tight buffer", color: "warning", detail: `Only ${Math.round(r.minMarginMs)} ms to spare at worst` };
  if (r.syncErrorMaxMs > 15)
    return { label: "Unsteady", color: "warning", detail: `Timing wobbled up to ${Math.round(r.syncErrorMaxMs)} ms` };
  return {
    label: "In sync",
    color: "success",
    detail: `±${Math.max(1, Math.round(r.syncErrorMaxMs + r.clockErrorMs))} ms · ${Math.round(r.minMarginMs)} ms to spare`,
  };
}

const SAFETY_MS = 60; // headroom on top of the worst case seen during the test

function CalibrationView({ cal, s, onApply }: { cal: CalibrationStatus; s: Status; onApply: (d: number) => void }) {
  const names = useMemo(() => Object.fromEntries((s.listeners ?? []).map((l) => [l.dev, l.name])), [s.listeners]);

  if (cal.state === "pending" || cal.state === "running") {
    const pct = cal.state === "pending" ? 0 : 1 - cal.remainingMs / cal.durationMs;
    return (
      <div className="flex flex-col gap-3 rounded-2xl border border-accent/40 p-4">
        <ProgressBar aria-label="Sync test progress" value={Math.round(pct * 100)}>
          <Label>{cal.state === "pending" ? "Starting…" : "Ticks playing on every device"}</Label>
          <ProgressBar.Output>{Math.ceil((cal.remainingMs + cal.startsInMs) / 1000)} s left</ProgressBar.Output>
          <ProgressBar.Track>
            <ProgressBar.Fill />
          </ProgressBar.Track>
        </ProgressBar>
        <p className="text-sm text-muted">
          Put two phones on speaker side by side. In sync, their ticks sound like a single click. An echo or flam means
          someone needs to adjust.
        </p>
      </div>
    );
  }

  if (cal.state === "cancelled") {
    return <p className="text-sm text-muted">Test stopped.</p>;
  }

  const devs = Array.from(new Set([...cal.expected, ...Object.keys(cal.results)]));
  const rows = devs.map((dev) => ({ dev, r: cal.results[dev], name: cal.results[dev]?.name || names[dev] || "Anonymous" }));
  const results = rows.map((x) => x.r).filter(Boolean) as CalibrationResult[];
  const waiting = rows.length - results.length;
  const verdicts = rows.map((x) => verdict(x.r));
  const problems = verdicts.filter((v) => v.color === "warning" || v.color === "danger").length;

  const needed = results.length ? Math.max(...results.map((r) => r.delayMs - r.minMarginMs + SAFETY_MS)) : null;
  const recommended = needed == null ? null : Math.min(2000, Math.max(80, Math.ceil(needed / 10) * 10));
  const spread = results.length ? Math.max(...results.map((r) => r.syncErrorMaxMs + r.clockErrorMs)) : 0;
  const canLower = recommended != null && !problems && recommended < s.delayMs - 50;
  const mustRaise = recommended != null && recommended > s.delayMs;

  return (
    <div className="flex flex-col gap-4">
      {results.length > 0 && (
        <Alert status={problems ? "warning" : "success"}>
          <Alert.Indicator>{problems ? <TriangleExclamationFill /> : <CircleCheckFill />}</Alert.Indicator>
          <Alert.Content>
            <Alert.Title>
              {problems
                ? `${problems} of ${rows.length} listener${rows.length > 1 ? "s" : ""} need${problems === 1 ? "s" : ""} attention`
                : `Everyone's in sync, within ±${Math.max(1, Math.round(spread))} ms`}
            </Alert.Title>
            <Alert.Description>
              {mustRaise
                ? `Raising the room delay to ${recommended} ms should stop the dropouts.`
                : canLower
                  ? `Buffers have room to spare. You could lower the delay to ${recommended} ms for less lag.`
                  : problems
                    ? "The delay is high enough. Check the devices flagged below."
                    : "The room delay suits this network."}
              {waiting > 0 && ` Waiting on ${waiting} result${waiting > 1 ? "s" : ""}.`}
            </Alert.Description>
          </Alert.Content>
          {(mustRaise || canLower) && recommended != null && (
            <Button size="sm" variant={mustRaise ? "primary" : "secondary"} onPress={() => onApply(recommended)}>
              Set {recommended} ms
            </Button>
          )}
        </Alert>
      )}
      {results.length === 0 && (
        <p className="text-sm text-muted">Collecting results from {rows.length} device{rows.length === 1 ? "" : "s"}…</p>
      )}

      <ul className="flex flex-col gap-2">
        {rows.map(({ dev, r, name }, i) => {
          const v = verdicts[i];
          return (
            <li key={dev} className="flex flex-col gap-2 rounded-2xl bg-default/50 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{name}</span>
                <Chip size="sm" variant="soft" color={v.color}>
                  <Chip.Label>{v.label}</Chip.Label>
                </Chip>
                <span className="text-xs text-muted">{v.detail}</span>
              </div>
              {r && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Stat label="timing error (max)" value={`${r.syncErrorMaxMs.toFixed(1)} ms`} tone={r.syncErrorMaxMs > 15 ? "warning" : undefined} />
                  <Stat label="spare time (min)" value={ms(r.minMarginMs)} tone={r.minMarginMs < 15 ? "warning" : undefined} />
                  <Stat label="network (median / max)" value={`${Math.round(r.netDelayMs)} / ${Math.round(r.netDelayMaxMs)}`} />
                  <Stat label="dropouts" value={r.late + r.underruns} tone={r.late + r.underruns ? "danger" : undefined} />
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <p className="text-xs text-muted">
        Browsers can't see Bluetooth delay, so a device on buds can pass the test and still sound late. Ask those people to
        move their <b>Bluetooth lag fix</b> slider during the next test until their ticks line up with yours.
      </p>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
