# OBS Studio

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for
[OBS Studio](https://obsproject.com/). It puts OBS's scenes on the Stream Deck and the touchscreen with a small
picture of each, shows what is on program (and preview in Studio Mode), and keeps an eye on the stream and the
recording: time on air, bitrate, dropped frames, CPU and disk space. Up to four OBS computers.

- **Scenes**: program large (and preview beside it in Studio Mode), then every scene as a tile with its picture,
  in the order of OBS's Scenes dock. Red is program, green is preview. In Studio Mode a tap puts a scene on
  preview, then TAKE; without it a tap cuts program to the scene (asking first when Arm scene keys is on).
- **Audio**: each input that has audio, with a level meter, its fader level and a mute button. The input on the
  Stream Deck's mute key is marked.
- **Status**: stream (LIVE with its time, bitrate, dropped frames, congestion), recording (time, size, disk
  free), a chart of the last four minutes of bitrate with dropped (network) and lagged (computer) frames,
  performance (CPU, memory, frame rate, render time) and the virtual camera, replay buffer and transition.
  Start and stop the stream or recording here, after a confirmation.
- **Setup**: the OBS computers (name, address, port, WebSocket password, the input on the mute key), Allow
  controls, Arm scene keys, and how often scene pictures refresh.

The header warns when the stream reconnects, drops frames, OBS lags or skips frames, CPU passes 85 % or the disk
has under 10 GB free. On a taller touchscreen (1920×1080) the program and preview pictures sit on top with
more rows of scenes under them.

The web view has the same pages. Each browser picks its own OBS computer; the panel and keys show the one
chosen at the panel. Cutting program, TAKE, stream and recording ask for a confirmation there; the WebSocket
password is set on its Setup page.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-9 | Scenes. Studio Mode: press to put the scene on preview. Without it: press to cut program to the scene, or press twice within 3 s with **Arm scene keys** on (the default). Red on program, green on preview |
| 10 | More scenes (with more than 9) |
| 11 | Studio Mode, on or off |
| 12 | Mute or unmute one input (chosen in Setup; OBS's first mic otherwise) |
| 13 | Stream: LIVE with its time, or off air. Start or stop: press twice within 3 s |
| 14 | Recording, with its time. Start or stop: press twice within 3 s |
| 15 | TAKE: preview to program with OBS's current transition (Studio Mode only) |

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) scenes fill every key but the last six: the page key,
then Studio Mode, mute, stream, record and TAKE end the bottom row. An XL shows 26 scenes a page. This needs
controller 0.21.0 or later; older controllers show the 15-key layout.

With **Allow controls** off (the default) the keys and screens only show what OBS is doing: TAKE reads VIEW
ONLY and nothing is sent.

## Scene pictures

Pictures come from obs-websocket's `GetSourceScreenshot`, which costs OBS a render each time. The module asks
only while a Scenes view is open (the panel showing this module's Scenes page, or a web view browser on its
Scenes page, not hidden), one at a time: program and preview at 512 px wide, then one other scene at 320 px in
turn. Setup sets the rate: off, one every 2 s, one a second (the default) or two a second. Pictures are JPEG
when OBS offers it, and get smaller if one would not fit a UI message (64 KB).

## OBS is the source of truth

Everything shown is read from OBS and kept only in memory. State holds which OBS computer the panel shows and
the scene page; config holds the computers (name, address, port, the mute key's input), the picture rate, Arm
scene keys and Allow controls (off by default), so named saves carry exactly those, plus the WebSocket
passwords, which are module secrets: in named saves (sealed with a passphrase in a download), never sent to a
UI. Starting, restoring a save, resuming after a power cut and reconnecting only read. Commands go out only when
someone presses a key or taps the panel or web view, and only with Allow controls on.

## What it reads and sends

[obs-websocket 5](https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md), a WebSocket
on port 4455 with an optional password, built into OBS 28 and later (Tools › WebSocket Server Settings). Only
requests that OBS 28 already has are used.

| | Requests |
| --- | --- |
| On connecting | `GetVersion`, `GetVideoSettings`, `GetSceneList`, `GetStudioModeEnabled`, `GetCurrentPreviewScene`, `GetCurrentSceneTransition`, `GetStreamStatus`, `GetRecordStatus`, `GetVirtualCamStatus`, `GetReplayBufferStatus`, `GetStats`, `GetInputList`, `GetSpecialInputs`, `GetInputMute` and `GetInputVolume` per input |
| Every 2 s | `GetStreamStatus`, `GetRecordStatus`, `GetStats` |
| Every 10 s | `GetSceneList`, `GetStudioModeEnabled` (events are the main source; this catches a missed one) |
| While a Scenes view is open | `GetSourceScreenshot` |
| Events | scenes, Studio Mode, stream/record/virtual camera/replay buffer state, mute and volume, transitions; `InputVolumeMeters` only while an Audio view is open (turned on and off with Reidentify) |
| Scene key, tile | `SetCurrentPreviewScene` (Studio Mode) or `SetCurrentProgramScene` |
| TAKE | `TriggerStudioModeTransition` |
| Studio key | `SetStudioModeEnabled` |
| Mute | `SetInputMute` |
| Stream, record | `StartStream`, `StopStream`, `StartRecord`, `StopRecord` |

**Commands have only been tried against the simulator.** Ask before pointing a development build with Allow
controls on at an OBS that is on air.

## Develop

Node.js 22 or later (the module uses Node's built-in WebSocket), and a checkout of the main
`rack-control-surface` repo, which holds the SDK until it is published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm test               # client and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated OBS on ws://127.0.0.1:4455: 11 scenes, 5 audio inputs
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Add a computer at `127.0.0.1` in the module's Setup and turn on Allow controls. `npm run sim -- --studio`
starts in Studio Mode, `--password pw` needs a password, `--count 2` starts a second OBS on port 4456, `--bare`
has no virtual camera or replay buffer. Make it act like a show with, for example,
`curl 'http://127.0.0.1:4455/sim/scene?name=Slides'` (someone switches scene in OBS),
`curl 'http://127.0.0.1:4455/sim/drop?frames=90'` (the network drops frames), `/sim/reconnecting?on=1`,
`/sim/lag?frames=30`, `/sim/disk?mb=3000` or `/sim/quit` (OBS closes); the full list is at the top of
`src/sim/obs.ts`. The simulator's pictures are PNG test cards with the scene name and a moving bar.
`RCS_OBS_STATS_MS` reads stats faster during development.

To check against a real OBS without changing it, leave Allow controls off: the module then only reads.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from the PR
title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch; `[skip release]`
skips it. The workflow tests, stamps the version into `module.json`, packs, signs and publishes
`obs-<version>.zip` and its `.sig` as a GitHub release here, where units find it through the module index in
[horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon and colour

`assets/icon.svg` is a plain broadcast glyph (a dot with two pairs of arcs), not the OBS logo. The accent colour
is a soft blue-violet chosen for this module. OBS and OBS Studio are trademarks of Hugh "Jim" Bailey and the OBS
Project. This module is not made or endorsed by the OBS Project.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, views, arming, pictures and meters, config, passwords and the messages its UIs send |
| `src/obs/computer.ts` | One OBS computer: connects, reads, follows events, keeps what it read in memory, sends commands |
| `src/obs/client.ts` | The obs-websocket connection: sign-in, requests, events, Reidentify |
| `src/obs/protocol.ts` | Op codes, event subscriptions, the sign-in hash, close and status codes |
| `src/sim/obs.ts`, `src/sim/ws.ts`, `src/sim/testcard.ts`, `src/sim-cli.ts` | The simulated OBS, its small WebSocket server and test-card pictures |
| `ui/index.html` | The panel UI: Scenes, Audio, Status, Setup |
| `web/index.html` | The web view's pages |
| `ui/common.js`, `web/common.js` | Shared UI helpers (pictures, formatting, the chart); the same file twice |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
