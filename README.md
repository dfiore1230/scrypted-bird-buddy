# Scrypted Bird Buddy

A development Scrypted plugin that discovers Bird Buddy feeders and exposes
their temporary HLS livestreams as on-demand Scrypted cameras.

The published npm package is
[`scrypted-bird-buddy`](https://www.npmjs.com/package/scrypted-bird-buddy).

## Status

This is the first implementation milestone: one feeder, moving video, and a
clean stop. It currently supports feeders that return an HLS `streamUrl`.
Feeders that require WebRTC are skipped.

The plugin does not support continuous streaming, recording, motion analysis,
or HomeKit export. It does not use Home Assistant or a separate go2rtc service.
Before waking a feeder, the plugin checks Bird Buddy's current state and refuses
states such as `DEEP_SLEEP`, `OFFLINE`, and firmware reset/update.

Scrypted is told the temporary HLS input is a cloud stream, so its Rebroadcast
plugin does not continuously prebuffer the signed URL by default. If prebuffer
was already enabled for the camera before upgrading, clear the camera's
**Prebuffered Streams** selection and reload the plugin.

## Install for development

1. Run `npm install`.
2. Set `scrypted.debugHost` in `.vscode/settings.json`.
3. Run `npm run build` once.
4. Run `npm run scrypted-deploy -- <SCRYPTED_IP>`, or press
   **Scrypted Debugger** in VS Code and enter your Bird Buddy
   email/password in the plugin settings.
5. Open the discovered feeder in Scrypted and disable prebuffering/recording.

The email/password option only works for Bird Buddy accounts that sign in
directly. Google or Facebook-only accounts are not supported by the upstream
API flow.

## Safety behavior

- Opening the live stream wakes the feeder.
- A manual On/Off control is available.
- Native **Start Stream**, **Stop Stream**, and **Restart Stream** buttons are
  available on the Bird Buddy camera.
- Stop force-closes the account-level Bird Buddy session, including one owned
  by another Bird Buddy client. Restart waits for the two-minute recovery
  window and then takes over the session.
- Sessions are shared by concurrent viewers.
- Only one feeder can own the account-level Bird Buddy session at a time.
- The default five-minute timer stops the feeder.
- Keepalives stop on a manual stop or normal device release.
- Credentials and signed stream URLs are not logged.

Bird Buddy does not capture its normal postcard events while a live session is
active. Do not test while the official app or Home Assistant is streaming from
the same account.

## Pilot checks

See [PORTING_PLAN.md](PORTING_PLAN.md) for the complete test and rollback plan.
Record the wake time, codec observed by Scrypted, and whether idle dashboard
refreshes request the stream before enabling broader use.

## Build and test

```sh
npm install
npm test
npm run build
```
