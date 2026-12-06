# Changelog

## 0.1.0-beta.22

- Connect with the WhatsApp Web version WhatsApp currently serves (looked up on every connect, 10 s bound, bundled version if the lookup fails). The version bundled in the pinned Baileys build went stale, and WhatsApp rejected it: every connect closed with code 405 and linked sessions stayed down. No re-pairing is needed; linked identity and state are unchanged.

## 0.1.0-beta.21

- Serve inbox reads, event polls and startup recovery from a sequence-ordered index built once per process from the captured message files, which stay canonical. A poll that is behind the capture cursor now costs its page instead of re-reading every message, which kept a large profile's service at 100% CPU and its event cursor from ever catching up. Writes keep the index current; restart rebuilds it, and a corrupt message file still fails closed.

## 0.1.0-beta.20

- Add account/chat-scoped `audio-transcribe` for a captured incoming voice note, independent of monitoring or reply permission. Reuse the existing configured transcriber, source limits, private originals and provider receipts.
- Retain bounded private media references during quiet incoming-audio capture, with explicit skipped status and no audio download. Recover older missing sources through one bounded native history request for the chosen note only.
- Reuse completed transcripts and pending recovery; preserve account boundaries, subscriptions and inbox/event identity. Phone history availability remains provider-dependent.
- Scan the captured inbox once during audio startup recovery, avoiding repeated full-inbox reads that can exceed the Docker health window on large profiles.

## 0.1.0-beta.19

- Skip inbox history reads when event polling has reached the capture cursor, so idle polling does not delay task activation behind repeated history scans.
- Refresh Baileys' media dependencies to sharp 0.35.5 and music-metadata 11.16.1, addressing their published image-decoder and media-parser security advisories.
- Include beta.18's watched document, image and video capture and manifest example. Requires Ez core 0.1.0-beta.50 or newer; older cores refuse the update and retain the installed version.
- Beta.18 remains an unpublished draft. Existing live-provider, phone-history, fresh-host and reboot acceptance limits remain as documented.

## 0.1.0-beta.18 — unpublished draft

- Capture watched TXT/PDF documents, JPEG/PNG/WebP images and MP4 clips through the existing private media path. Preserve captions, original bytes and transcripts, with explicit history recovery and idempotent replay.
- Add a representative manifest example for tool discovery. Live provider, phone-history, fresh-host and reboot acceptance limits remain as documented.
- Requires Ez core 0.1.0-beta.50 or newer for the manifest example.
  Older cores refuse the update and retain the installed version.

## 0.1.0-beta.17

- Correct the current beta version in the README and release guide, carrying
  forward beta.16 provider behavior and explicit command exposure unchanged.

## 0.1.0-beta.16

- Stop retrying expired unlinked QR sessions indefinitely. Explicit setup starts
  the next attempt, preserving credentials; linked accounts still reconnect.

- Restore native full-sync registration and initial identity synchronization.
  Remove the overrides that changed the registration payload from a plain
  Baileys bridge and suppressed all initial history mappings. Compare the full
  encoded registration payload in regression tests; live linking remains a QA gate.

- Add explicit account/chat-scoped `history` requests using a captured message
  boundary, plus `history-status`. Persist only matching bounded on-demand
  responses without agent wakeups; preserve partial coverage and uncertainty.
  Remove the blanket history-sync rejection so native identity mapping and
  requested responses can be processed. Live phone history retrieval is unverified.

- Remove the forced 60-second QR rotation override. Keep Baileys' first-QR and
  replacement-QR timing, report remaining time, and reject expired QR exports.
  Previously, a replacement QR could still be offered after the provider's
  normal 20-second rotation window. Real successful pairing remains a live QA gate.

- Link named WhatsApp accounts for distinct purposes in one registered plugin.
  Keep existing data as default and isolate profiles, QR images, inboxes, policies,
  source sockets and receipts. Require explicit account selection for operational
  commands once multiple accounts exist.
- Allow socket-only setup inspection and account-scoped private QR export.
- Verify account boundaries and Docker crash/restart using synthetic providers;
  live multiple-phone pairing and delivery remain unverified.

## 0.1.0-beta.15

- Adopt the corrected shared publisher main-CI selection. Preserve the reviewed WhatsApp runtime and earlier immutable unpublished candidates.
- Testing beta; previously documented live-provider and fresh-host acceptance limits remain.

## 0.1.0-beta.14

- Prepare a fresh immutable candidate from the reviewed latest-tag publisher
  migration; beta.13 remains an unpublished draft and is not overwritten.
- Publish approved betas to npm `latest` through the shared OIDC publisher,
  retaining SemVer and GitHub prerelease status and stable-only update policies.
- Include beta.13's revoked-session repair, individual task capture/sending,
  group JIDs and incoming-only watches. Runtime code and dependencies are
  unchanged from that reviewed candidate.
- Live account onboarding, group-recipient, fresh-host/reboot and agent-led
  upgrade acceptance remain deferred; automated fixtures do not prove delivery.

## 0.1.0-beta.13 — unpublished draft

- Repair explicitly revoked (401) authentication while preserving the pinned
  identity, captured records, watches and uncertain operation receipts.
- Use the reviewed shared OIDC publisher for exact-artifact beta publication.

- Support exact group JIDs and persistent incoming-only conversation watches
  with revocation, preserving core-owned authorization and uncertain receipts.
- Make verified shipping proactive and agent-owned. Synthetic transport tests
  pass; live group-recipient and final fresh-host/reboot acceptance remain pending.

- Support core message-v1 task capture and sending for individual contacts, with
  expected-account checks and idempotent bound receipts. Declare command exposure.

## 0.1.0-beta.12 — self-upgrade beta

- Declare updater protocol 1 and state-schema compatibility for main-managed upgrades.
- Require verified main Telegram onboarding before plugin installation and QR linking.
- Document retained accounts, migration boundaries and isolated contributor worktrees.
- Provider implementation/dependencies are unchanged. Automated and synthetic Docker
  checks cover the plugin; live account/VM upgrade acceptance remains pending.

Private QA versions beta.3 through beta.11 were not public releases; some were
deliberately broken rollback fixtures and must never be published.

## 0.1.0-beta.2 — distribution preparation (not published)

- Publish under `@jc_stack/ez-whatsapp`; GitHub remains `jdorado/ez-whatsapp`.
- Document pinned npm downloads and retain the beta-only distribution channel.
- Runtime behavior and dependencies are unchanged from beta.1. Live account and
  reboot acceptance remain deferred.

## 0.1.0-beta.1 — initial public beta

- Independent Docker WhatsApp linked-device CLI and agent skill.
- QR onboarding and identity check, text sends with operation keys and receipts,
  bounded captured inbox and explicit subscription policy for host attention.
- Private profile persistence, data-preserving removal and synthetic tests.
- Public contribution, security, packaging and release instructions.

Limits: unofficial Baileys integration; captured history only, no media download
or transcription. Acceptance is not delivery; uncertain sends are not retried.
The provider dependency stack includes GPL-3.0 libsignal (see notices).

Beta acceptance: automated tests, packed installs and Docker fixtures only. Live
provider onboarding and reboot verification are deferred, not marked passed.
# Unreleased

- Transcribe new voice notes in watched conversations through privately configured
  Gemini credentials. Preserve private audio provenance and pass transcripts
  through existing authorized events; bound downloads and avoid automatic retry.
- Upload bounded Ogg Opus voice replies generated by the existing core renderer; preserve transcript/audio receipt keys and provider resend metadata. No second speech generator.
