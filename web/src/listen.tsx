import "./styles.css";

import {
  AntennaSignal,
  ArrowRotateLeft,
  Ban,
  CircleCheckFill,
  Display,
  Headphones,
  Lock,
  PersonXmark,
  Persons,
  TriangleExclamationFill,
} from "@gravity-ui/icons";
import {
  Alert,
  Button,
  Card,
  Chip,
  Description,
  Disclosure,
  Input,
  Label,
  ProgressBar,
  Slider,
  Spinner,
  TextField,
} from "@heroui/react";
import { StrictMode, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { LevelBars, Logo, Stat, ms, store } from "./components/ui";
import type { CloseReason, Status } from "./lib/api";
import { getStatus } from "./lib/api";
import { Player, deviceId } from "./lib/player";
import type { PlayerSnapshot } from "./lib/player";

const [savedName, saveName] = store("ap.name", "");
const [savedVol, saveVol] = store("ap.vol", "100");
const [savedAdjust, saveAdjust] = store("ap.adjust", "0");

function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  const [name, setName] = useState(savedName);
  const [joining, setJoining] = useState(false);

  useEffect(() => {
    getStatus()
      .then((s) => {
        setStatus(s);
        document.title = `${s.room} · Audio Party`;
      })
      .catch(() => {});
  }, []);

  const join = async () => {
    setJoining(true);
    saveName(name.trim());
    const p = new Player({
      dev: deviceId(),
      name: name.trim(),
      volume: +savedVol / 100,
      adjustMs: +savedAdjust,
      delayMs: status?.delayMs ?? 300,
    });
    await p.start();
    setPlayer(p);
    setJoining(false);
  };

  const leave = () => {
    player?.stop();
    setPlayer(null);
  };

  return (
    <div className="hero-glow min-h-dvh">
      <main className="mx-auto flex min-h-dvh max-w-md flex-col gap-5 px-4 pt-8 pb-10">
        <header className="flex items-center gap-3">
          <Logo size={44} />
          <div className="min-w-0">
            <div className="text-xs font-medium tracking-wider text-muted uppercase">Audio Party</div>
            <h1 className="truncate text-2xl leading-tight font-semibold">{status?.room ?? "Connecting…"}</h1>
          </div>
        </header>

        {player ? (
          <Listening player={player} onLeave={leave} onRejoin={() => { leave(); join(); }} />
        ) : (
          <JoinForm name={name} setName={setName} onJoin={join} joining={joining} status={status} />
        )}
      </main>
    </div>
  );
}

function JoinForm({
  name,
  setName,
  onJoin,
  joining,
  status,
}: {
  name: string;
  setName: (v: string) => void;
  onJoin: () => void;
  joining: boolean;
  status: Status | null;
}) {
  return (
    <>
      <Card className="gap-5 p-5">
        <div className="flex flex-wrap items-center gap-2">
          {status ? (
            <Chip color="success" variant="soft" size="sm">
              <span className="live-dot size-1.5 rounded-full bg-success" />
              <Chip.Label>Live now</Chip.Label>
            </Chip>
          ) : (
            <Chip size="sm" variant="soft">
              <Chip.Label>Looking for the host…</Chip.Label>
            </Chip>
          )}
          {status?.listenerCount ? (
            <Chip size="sm" variant="soft">
              <Persons width={12} />
              <Chip.Label>{status.listenerCount} listening</Chip.Label>
            </Chip>
          ) : null}
          {status?.locked ? (
            <Chip size="sm" color="warning" variant="soft">
              <Lock width={12} />
              <Chip.Label>Closed to new listeners</Chip.Label>
            </Chip>
          ) : null}
        </div>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onJoin();
          }}
        >
          <TextField value={name} onChange={setName} maxLength={40} autoComplete="nickname" name="name" variant="secondary">
            <Label>Your name</Label>
            <Input placeholder="e.g. Sam" className="text-base" />
            <Description>So the host knows who's listening.</Description>
          </TextField>
          <Button type="submit" size="lg" className="h-14 w-full text-lg" isPending={joining}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <Headphones />}
                Join &amp; listen
              </>
            )}
          </Button>
        </form>
      </Card>

      <ul className="flex flex-col gap-3 px-1 text-sm text-muted">
        <Tip icon={<Headphones />}>Plug in earphones or connect your Bluetooth buds first.</Tip>
        <Tip icon={<Display />}>Keep this tab open and the screen on. Phones pause web audio when locked.</Tip>
        <Tip icon={<AntennaSignal />}>Stay on the same Wi-Fi as the host.</Tip>
      </ul>
    </>
  );
}

function Tip({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="mt-0.5 text-accent [&_svg]:size-4">{icon}</span>
      <span>{children}</span>
    </li>
  );
}

const PHASE_TEXT: Record<string, { title: string; color: "success" | "warning" | "danger" | "default" }> = {
  connecting: { title: "Connecting…", color: "warning" },
  syncing: { title: "Syncing clock…", color: "warning" },
  playing: { title: "Listening", color: "success" },
  waiting: { title: "Waiting for the host…", color: "warning" },
  retrying: { title: "Connection lost, retrying…", color: "danger" },
  idle: { title: "Stopped", color: "default" },
  closed: { title: "Disconnected", color: "danger" },
};

function Listening({ player, onLeave, onRejoin }: { player: Player; onLeave: () => void; onRejoin: () => void }) {
  const s = useSyncExternalStore(player.subscribe, player.getSnapshot);
  const [vol, setVol] = useState(+savedVol);
  const [adjust, setAdjust] = useState(+savedAdjust);
  const readLevel = useCallback(() => player.level(), [player]);

  if (s.phase === "closed") return <Closed reason={s.closeReason!} onRejoin={onRejoin} />;

  const phase = PHASE_TEXT[s.phase] ?? PHASE_TEXT.connecting;
  const struggling = s.phase === "playing" && s.marginMs < 10 && !s.calibrating; // marginMs covers the last ~3 s

  return (
    <div className="flex flex-col gap-4">
      <Card className="gap-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <Chip color={phase.color} variant="soft">
            {s.phase === "playing" ? (
              <span className="live-dot size-2 rounded-full bg-success" />
            ) : (
              <Spinner size="sm" color="current" />
            )}
            <Chip.Label>{phase.title}</Chip.Label>
          </Chip>
          {s.phase === "playing" && (
            <span className="text-sm text-muted tabular-nums" title="Time from the host's PC to your ears. Everyone hears the same moment.">
              {struggling ? "Falling behind" : "In sync"} · {s.delayMs} ms behind
            </span>
          )}
        </div>
        <LevelBars read={readLevel} className="mt-1" />
      </Card>

      {s.calibrating ? <CalibrationBanner player={player} s={s} /> : s.lastCal ? <CalibrationDone s={s} /> : null}

      {struggling && (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Audio arriving too late</Alert.Title>
            <Alert.Description>
              Your Wi-Fi is slower than the room delay allows. Move closer to the router, lower "Bluetooth lag fix", or ask
              the host to raise the delay.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      <Card className="gap-6 p-5">
        <Slider
          value={vol}
          minValue={0}
          maxValue={200}
          step={1}
          onChange={(v) => {
            const n = v as number;
            setVol(n);
            player.setVolume(n / 100);
          }}
          onChangeEnd={(v) => saveVol(String(v))}
          formatOptions={{ style: "unit", unit: "percent" }}
          className="w-full"
        >
          <Label>Volume</Label>
          <Slider.Output />
          <Slider.Track>
            <Slider.Fill />
            <Slider.Thumb />
          </Slider.Track>
        </Slider>

        <div className="flex flex-col gap-1.5">
          <Slider
            value={adjust}
            minValue={0}
            maxValue={400}
            step={10}
            onChange={(v) => {
              const n = v as number;
              setAdjust(n);
              player.setAdjust(n);
            }}
            onChangeEnd={(v) => saveAdjust(String(v))}
            formatOptions={{ style: "unit", unit: "millisecond" }}
            className="w-full"
          >
            <Label>Bluetooth lag fix</Label>
            <Slider.Output />
            <Slider.Track>
              <Slider.Fill />
              <Slider.Thumb />
            </Slider.Track>
          </Slider>
          <p className="text-xs text-muted">
            Bluetooth buds add a delay your phone can't measure. If you hear yourself behind others or the video, slide
            this up until it lines up. Leave it at 0 for wired earphones.
          </p>
        </div>
      </Card>

      <Disclosure>
        <Disclosure.Heading>
          <Button slot="trigger" variant="ghost" className="w-full justify-between text-muted">
            Connection details
            <Disclosure.Indicator />
          </Button>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="grid grid-cols-3 gap-2 pt-2">
            <Stat label="network" value={ms(s.netDelayMs)} hint="Time from capture on the host to arrival here (median)" />
            <Stat label="jitter" value={ms(s.jitterMs)} hint="How much the network delay varies" />
            <Stat
              label="headroom"
              value={ms(s.marginMs)}
              tone={s.marginMs < 10 ? "danger" : s.marginMs < 40 ? "warning" : undefined}
              hint="Smallest spare time before a chunk had to play. Below ~20 ms risks dropouts."
            />
            <Stat
              label="timing error"
              value={`${s.syncErrorMs.toFixed(1)} ms`}
              tone={s.syncErrorMs > 10 ? "warning" : undefined}
              hint="How far scheduled playback is from the shared target"
            />
            <Stat label="dropouts" value={s.underruns + s.late} tone={s.underruns + s.late ? "warning" : undefined} hint="Times audio ran out or arrived too late" />
            <Stat label="kbit/s" value={s.kbps || "–"} />
            <Stat label="output lag" value={ms(s.outputLatencyMs)} hint="What this browser reports for its speaker path (compensated)" />
            <Stat label="clock ±" value={`${s.clockErrorMs.toFixed(1)} ms`} hint="Uncertainty of the clock sync with the host" />
            <Stat label="corrections" value={s.resyncs} hint="Times playback jumped to get back on time" />
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>

      <Button variant="tertiary" className="w-full" onPress={onLeave}>
        Leave
      </Button>
    </div>
  );
}

function CalibrationBanner({ player, s }: { player: Player; s: PlayerSnapshot }) {
  const [flash, setFlash] = useState<{ n: number; accent: boolean }>({ n: 0, accent: false });
  useEffect(() => player.onTick((accent) => setFlash((f) => ({ n: f.n + 1, accent }))), [player]);
  return (
    <Card className="gap-3 border border-accent/40 p-5">
      <div className="flex items-center gap-4">
        <div className="relative grid size-12 shrink-0 place-items-center">
          <span
            key={flash.n}
            className={`tick-ring absolute inset-0 rounded-full ${flash.n ? "tick-flash" : ""} ${flash.accent ? "bg-accent" : "bg-accent/50"}`}
          />
          <span className={`relative size-5 rounded-full ${flash.accent ? "bg-accent" : "bg-accent/70"}`} />
        </div>
        <div className="min-w-0">
          <div className="font-semibold">Sync test running</div>
          <p className="text-sm text-muted">
            Listen to the ticks. Next to another phone on speaker, they should sound like one click.
          </p>
        </div>
      </div>
      <ProgressBar aria-label="Sync test progress" value={Math.round(s.calProgress * 100)} size="sm">
        <ProgressBar.Track>
          <ProgressBar.Fill />
        </ProgressBar.Track>
      </ProgressBar>
    </Card>
  );
}

function CalibrationDone({ s }: { s: PlayerSnapshot }) {
  const r = s.lastCal!;
  const ok = r.late + r.underruns === 0 && r.minMarginMs >= 15 && r.syncErrorMaxMs <= 15;
  return (
    <Alert status={ok ? "success" : "warning"}>
      <Alert.Indicator>{ok ? <CircleCheckFill /> : <TriangleExclamationFill />}</Alert.Indicator>
      <Alert.Content>
        <Alert.Title>{ok ? "Sync test passed" : "Sync test found problems"}</Alert.Title>
        <Alert.Description>
          {ok
            ? `Playback stayed within ±${Math.max(1, Math.round(r.syncErrorMaxMs + r.clockErrorMs))} ms of everyone else, with ${Math.round(r.minMarginMs)} ms to spare.`
            : r.late + r.underruns > 0
              ? `${r.late + r.underruns} chunks came too late. The host should raise the room delay.`
              : `Timing wobbled by up to ${Math.round(r.syncErrorMaxMs)} ms.`}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

const CLOSED: Record<CloseReason, { title: string; text: string; icon: React.ReactNode; status: "danger" | "warning" | "default"; rejoin?: string }> = {
  removed: {
    title: "The host removed you",
    text: "You've been taken out of the party.",
    icon: <PersonXmark />,
    status: "warning",
    rejoin: "Try to rejoin",
  },
  blocked: {
    title: "This device is blocked",
    text: "The host blocked this device from the party.",
    icon: <Ban />,
    status: "danger",
  },
  locked: {
    title: "The party is closed",
    text: "The host isn't letting new listeners in right now.",
    icon: <Lock />,
    status: "warning",
    rejoin: "Try again",
  },
  replaced: {
    title: "Playing somewhere else",
    text: "This device joined from another tab or window.",
    icon: <Display />,
    status: "default",
    rejoin: "Listen here instead",
  },
  ended: {
    title: "The party's over",
    text: "The host stopped sharing audio.",
    icon: <Headphones />,
    status: "default",
    rejoin: "Rejoin",
  },
};

function Closed({ reason, onRejoin }: { reason: CloseReason; onRejoin: () => void }) {
  const c = useMemo(() => CLOSED[reason] ?? CLOSED.ended, [reason]);
  return (
    <Card className="items-center gap-4 p-8 text-center">
      <div
        className={`grid size-16 place-items-center rounded-full [&_svg]:size-7 ${
          c.status === "danger" ? "bg-danger/15 text-danger" : c.status === "warning" ? "bg-warning/15 text-warning" : "bg-default text-muted"
        }`}
      >
        {c.icon}
      </div>
      <div>
        <h2 className="text-xl font-semibold">{c.title}</h2>
        <p className="mt-1 text-muted">{c.text}</p>
      </div>
      {c.rejoin && (
        <Button variant="secondary" onPress={onRejoin}>
          <ArrowRotateLeft />
          {c.rejoin}
        </Button>
      )}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
