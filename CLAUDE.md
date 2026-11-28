# OBS Studio module

A Rack Control Surface module for OBS Studio (obs-websocket 5, built into OBS 28 and later); see README.md. Built
like the other module repos (rcs-eventmaster, rcs-PixelHue): SDK linked from a rack-control-surface checkout,
signed releases on every merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real OBS computers

An OBS computer on a show is live equipment. Reading from it is fine (every `Get…` request, and turning the
audio meter feed on or off with Reidentify). **Ask Zac before sending any command to a real OBS**
(SetCurrentProgramScene, SetCurrentPreviewScene, TriggerStudioModeTransition, SetStudioModeEnabled,
Start/StopStream, Start/StopRecord, SetInputMute, or any other request that changes OBS). Develop against the
simulator (`src/sim`, `npm run sim`).

OBS is the source of truth: config and state hold only the module's own settings; start, restore and reconnect
only read; commands go out only on an operator action with Allow controls on. WebSocket passwords go in secrets.

`ui/common.js` and `web/common.js` are the same file (a test checks it).
