# Bird Buddy for Scrypted: Porting Plan

## Goal

Build a native Scrypted camera plugin for Bird Buddy. Opening an intentional live view in Scrypted should wake the feeder, play moving video, and close the Bird Buddy session after a short timeout. Neither Home Assistant nor a separately deployed go2rtc instance should be required for the initial version.

The existing Home Assistant livestream integration and postcard automation stay in place during development. Do not have both integrations request a stream during normal tests; use a separate conflict test for that behavior.

## Scope and known constraints

- Start with the existing feeder and the temporary HLS stream used by [Bird Buddy Livestream v1.3.1](https://github.com/barloew/birdbuddy-livestream/tree/v1.3.1). Compatibility with newer WebRTC feeders is out of scope.
- The Home Assistant plugin uses `pybirdbuddy` plus its own session watcher. The plugin is MIT-licensed and `pybirdbuddy` is MIT-0; preserve applicable notices when reusing code.
- The upstream integration uses a private Bird Buddy cloud API. A future API change can break login or playback. Do not promise offline or local camera operation.
- The feeder can take tens of seconds to wake. Bird Buddy limits concurrent live sessions and does not capture its own visitor postcards during a live session.
- Live viewing only for v1. Default to a five-minute viewing cap. Leave recording, motion analysis, continuous streaming, and HomeKit export out of the pilot.

## Implementation milestones

### 1. Prove playback and wake behavior

1. Scaffold a development plugin against the [Scrypted SDK](https://developer.scrypted.app/). Register one camera using the SDK's `VideoCamera` interface and follow [Scrypted's RTSP plugin](https://github.com/koush/scrypted/tree/main/plugins/rtsp) for camera integration patterns.
2. Use a short-lived Bird Buddy test session to hand the HLS input to Scrypted's FFmpeg pipeline. Start with the original HEVC stream; verify playback in the target Scrypted client and transcode to H.264 only if needed. Keep temporary URLs out of source, logs, and diagnostics.
3. Instrument request types without logging secrets. Check whether dashboard thumbnails, snapshots, prebuffer, or stream probes request video while nobody is watching. Make snapshots use a cached frame or placeholder without waking the feeder. If the SDK cannot reliably distinguish intentional playback from background requests, require an explicit **Start live view** control rather than letting background traffic wake the feeder.

**Exit criterion:** The target client shows moving video and the idle dashboard does not start a Bird Buddy session. If direct HLS is not reliable, record the failure and evaluate an internal relay before committing to a separate service.

### 2. Port the session controller

1. Extract the Home Assistant-independent parts of the upstream watcher: account login, feeder discovery, wake-up, stream readiness, keepalive, URL refresh, and stop. Pin the source revision and tested dependency versions. Do not copy HA-specific entities, configuration flows, or its go2rtc orchestration.
2. Verify that the installed Scrypted runtime can package and run the Python dependencies. Prefer reusing the Python session code. If a Scrypted SDK boundary needs TypeScript, keep it thin and keep the session logic in Python rather than duplicating the protocol.
3. Register one Scrypted camera per discovered feeder using a stable identifier. Use one session controller per feeder and serialize session starts; simultaneous viewers should share the same active session. Handle account-level conflicts without force-stopping another client.

**Exit criterion:** Scrypted can discover the feeder, start and stop video without HA, and serve two viewers from one session.

### 3. Add lifecycle controls and diagnostics

- Provide a bounded wake timeout, a five-minute viewing cap, and a manual stop control. Clean up keepalive tasks and remote or local resources after stop, errors, or graceful plugin shutdown. Test abrupt restart separately; if cleanup cannot run, report or recover from a stale session without taking over another client's stream.
- Report actionable states such as *Idle*, *Waking up*, *Live*, *Asleep*, *Already streaming*, and *Error*. Avoid unlimited retries and avoid starting a new session automatically after restart.
- Use Scrypted's settings UI for credentials and verify how the installed runtime stores them. Do not log passwords, tokens, signed URLs, or raw request errors that contain them. Use redacted or synthetic fixtures in tests.

**Exit criterion:** Stop, timeout, and failure return the camera to a safe idle state; the feeder is not left streaming after a normal shutdown.

### 4. Pilot and roll back

Install the plugin in development mode beside the existing Home Assistant setup. Keep prebuffering and recording off for the new camera. Run these checks before making it the default way to view the feeder:

| Test | Expected outcome |
|---|---|
| Cold start in daylight | The feeder wakes and moving video appears within the configured startup timeout. |
| Dashboard idle and thumbnail refresh | No Bird Buddy session starts. |
| Two simultaneous viewers | Both see video; the plugin starts only one Bird Buddy session. |
| Manual stop and five-minute timeout | Video ends, the plugin stops the session, and the feeder returns to idle. |
| App or HA already streaming | Scrypted reports the conflict without interrupting the existing session. |
| Network failure, expired URL, or plugin restart | Recovery is bounded; there is no runaway retry loop or second unmanaged session. |
| Normal operation after the test | The existing HA setup still works, and the next natural bird visit can produce a postcard. If no visit occurs, mark this check pending. |

**Rollback:** Stop the Scrypted stream and disable or remove the development plugin. Confirm the feeder is back to idle and Home Assistant remains unchanged.

## First deliverable

A development plugin for one feeder that demonstrates **open live view in Scrypted, see moving video, stop cleanly**. Record the observed wake time, codec used, and whether Scrypted made any background requests before deciding how to package the full port.
