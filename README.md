# Audio Party

Watch a movie on a PC and send its audio to everyone's phone over Wi-Fi.
Each person listens with their own earphones, Bluetooth buds or speaker, at their own volume.

```
 PC (host)                                Phones / laptops (listeners)
 ┌─────────────────────────┐   Wi-Fi     ┌──────────────────────────┐
 │ movie → "Audio Party"   │  raw PCM    │ browser → Web Audio  🎧  │
 │ output → audio_party.py │ ──────────▶ │ (no app install)         │
 └─────────────────────────┘   HTTP      └──────────────────────────┘
```

## Run it (Linux + PipeWire)

Build the web app once (needs Node 20+; only needed again after changing `web/src`):

```bash
cd web && npm install && npm run build && cd ..
```

Then start the party:

```bash
python3 audio_party.py
```

- It prints a URL (for example `http://192.168.1.8:8765/`). Open `http://localhost:8765/host` on the PC for the host panel.
- Guests open that URL on the **same Wi-Fi**, type a name and tap **Join & listen**.
- Play the movie. Press Ctrl+C to end the party; guests see "The party's over".

The server needs only Python's standard library and PipeWire's `pw-record`. Node is used only to build `web/dist`.

### Modes

| `--mode` | What happens |
|---|---|
| `virtual` (default) | Creates an output device called **Audio Party** and makes it the default while the party runs. The PC speakers stay silent, so audio goes to the listeners only. Your original output is restored on exit. |
| `mirror` | Copies whatever is playing on the normal speakers. Use this if some people should still hear the room speakers. |

Other flags: `--port`, `--name "Movie night"`, `--channels 1` (mono, half the bandwidth), `--delay 300` (starting room delay in ms), and
`--cmd "<command>"` to use any capture program that writes raw s16le PCM to stdout. For example, on plain PulseAudio:
`--cmd "parec --raw --format=s16le --rate=48000 --channels=2 -d @DEFAULT_MONITOR@"`.

## Host panel

`http://localhost:8765/host`. The controls work only from the PC running the party. Opened from any other device, the panel is view-only.

- **Invite:** a QR code and link, plus a **Let new people join** switch. Turn it off once everyone is in. People already listening can still reconnect after a Wi-Fi blip.
- **Listening now:** who's connected, with live health for each device (In sync / Tight buffer / Lagging) and network figures.
  - **Remove** disconnects someone; they can tap Join again.
  - **Block** disconnects the device and keeps it out until you unblock it under *Blocked devices*.
- **Sync:** the **room delay** slider sets how far behind the PC everyone plays. A longer delay rides out patchy Wi-Fi; a shorter one means less lag to correct in your player.
- **Sync test:** pause the movie and press **Run sync test**. For 8 seconds every device plays the same metronome ticks in place of the movie.
  - Each device measures its timing error, its spare buffer time, dropouts and network delay, then reports back.
  - The panel gives a pass or a problem for each listener and recommends a room delay you can apply with one click.
  - You can also check by ear: put two phones on speaker side by side. When they are in sync, the ticks sound like a single click.

## Tips

- **Guests can't open the page?** The usual cause is the host's firewall. Ubuntu's ufw drops all incoming connections by default, and the host prints a warning at startup when it finds this. Allow the port once:
  `sudo ufw allow 8765/tcp`. Opening the URL on the host itself still works when the firewall blocks it, so always test from a phone.
  Some guest, office or public networks also block traffic between devices ("client isolation"). If that happens, use a hotspot instead.
- **Hotspot:** `nmcli device wifi hotspot` (or the Wi-Fi settings) makes the PC an access point, usually at `10.42.0.1`. The host prints every address it can be reached on. It serves the QR code itself, so the QR works with no internet.
- **Lip sync.** Everyone hears the sound exactly one *room delay* (default 300 ms) after the PC plays it. Set your player's audio delay to minus that amount, as the host panel shows: in VLC, Tools → Track Synchronization; in mpv, press `Ctrl -`. The picture then lines up with what guests hear.
- **Dropouts?** Run the sync test from the host panel. It tells you whether to raise the room delay and offers a one-click fix. If the Wi-Fi is solid, it will suggest lowering the delay to cut lag.
- **Bluetooth buds** add 100–250 ms that browsers can't measure. Guests on buds should move their *Bluetooth lag fix* slider while the test ticks play, until their ticks line up with everyone else's.
- Keep the listener tab open with the screen on. iOS in particular pauses web audio when the screen locks.

## How it works

- **Host** ([audio_party.py](audio_party.py)): `pw-record` captures 48 kHz stereo 16-bit audio, either from the virtual sink or from the speakers' monitor. A thread cuts it into 20 ms chunks and stamps each with its capture time on the host clock (`[seq][flags][t]` + PCM). Chunks go to a queue for each listener, and a threaded HTTP server streams each queue to its listener as one long response.
  - If a listener's queue backs up past 1 s, the backlog is dropped so that device returns to live audio.
  - While nothing is playing, the server sends silence, which keeps connections alive.
  - While a sync test runs, the chunks carry metronome ticks and a calibration flag.
  - Removing or blocking someone, or ending the party, sends a final control frame with the reason, so the listener page explains what happened and doesn't retry.
- **Listener** (React + [HeroUI](https://heroui.com) in [web/src](web/src), audio engine in [player.ts](web/src/lib/player.ts)):
  - **Clock sync:** repeated round trips to `/api/time` estimate the host clock to within a few ms. The best of several samples is kept, and the estimate is refreshed every 10 s.
  - **Shared target:** each chunk is scheduled so it reaches the ears at `t + room delay` on the host clock. `AudioContext.getOutputTimestamp()` maps that onto the audio clock and accounts for the device's reported output latency. Every device aims at the same instant, so they play in step.
  - **Drift:** the clocks drift apart slowly. A playback-rate nudge of up to ±0.6%, which is inaudible, keeps playback on target. Bigger errors skip a chunk or leave a short gap. Chunks that arrive after their play time are counted as late.
  - **Reports:** each device sends its stats to the host every second. After a sync test it sends a summary of that window.
- The stream is plain PCM, not Opus, because browsers expose WebCodecs and AudioWorklet only on HTTPS pages. Plain PCM works on a plain-HTTP LAN page. Each listener uses about 1.5 Mbit/s, which is fine on home Wi-Fi for a room full of people.
- **Frontend dev:** with the party running, `cd web && npm run dev` serves the pages with hot reload and proxies `/api` and `/stream` to port 8765.

## Next steps

- Windows and macOS capture (WASAPI loopback / ScreenCaptureKit) behind the same `--cmd` interface
- Opus compression, with HTTPS via a self-signed certificate or a native app
- Optional room PIN
- Applying the sync-test recommendation automatically
- Acoustic calibration with the phone mic, to measure Bluetooth delay (needs HTTPS)
- Background playback on iOS (would need a native or PWA wrapper)

## License

[MIT](LICENSE). The libraries in the web app keep their own licenses: MIT, plus Apache-2.0 for HeroUI.
