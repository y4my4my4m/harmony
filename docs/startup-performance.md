# Startup to visible messages

This note summarizes an investigation into how long the web client takes to show the first
messages of a channel after a cold start, a reload, or a server switch. It covers the retained
source changes, the numbers that support them, the experiments that did not hold, and the limits
of the measurements. It is an investigation note, not a deployment report.

Nothing here was merged or deployed to production as part of this work. Raw traces, HAR files,
cookies, storage, message text, account identifiers and device identifiers are not published.

## What is measured

The browser journeys use a signed-in fixture account that owns two servers. Each server's general
channel contains three seeded messages with distinct text. The primary metric is:

- **ready**: from navigation (or a click) until the first seeded message is visible, with every
  seeded line rendered.

The browser spec also asserts that the expected server's messages are present and the other
server's messages are gone after a switch, so a blank list or a stale list does not count as ready.
The run sets no tight time bound: on a development server, module compilation and host load can
move the number more than the application does.

## Reproduce

The E2E stack uses a project name and port from the environment. Use placeholders for local runs:

```bash
E2E_PROJECT=<project> E2E_PORT=<api-port> bash e2e/stack.sh up
STARTUP_PERF=1 BASE_URL=http://localhost:<web-port> npx playwright test --project=journeys startup-perf --retries=0 --workers=1
E2E_PROJECT=<project> E2E_PORT=<api-port> bash e2e/stack.sh down
```

Timing samples are opt-in with `STARTUP_PERF=1`; normal journey runs skip them.
`BASE_URL` names the dev-server port and must differ from `E2E_PORT`. The committed Playwright
config expects a system Chrome; on another host, point `launchOptions.executablePath` at the local
binary in a run-only config.

The generated stack files are fixed paths inside the checkout. Running `up` or `down` for one
project can rewrite those files while another stack from the same checkout is live. Use a separate
checkout or a separate copy for an isolated run, and do not tear down a stack that is still in use.

The mobile profile is opt-in through `playwright.mobile-perf.config.ts` and
`e2e/specs/startup-mobile-perf.spec.ts`, using a production build served by `vite preview`, mobile
emulation, and network/CPU throttling: `set -a; source e2e/stack.env; set +a && npm run build`, then
`npx playwright test -c playwright.mobile-perf.config.ts`.

## Retained source fixes

Four startup fixes are retained on this branch. A fifth change, the asynchronous favicon badge, is
kept on its own branch and pull request because it removes a blocking failure mode rather than
improving the normal startup path.

### 1. One full profile read instead of two

The profile store records the auth user id its loaded profile belongs to
(`profileAuthUserId`) and exposes `ensureProfileByAuthUserId`. The action skips a fetch only when a
profile is loaded, the last fetch did not fail, and the recorded auth user id matches. A different
account, a failed fetch, or `clearProfile` still fetches. `fetchProfile`, which replaces the loaded
profile but keys on `profiles.id`, clears the marker so a later ensure does not trust it.

`BaseLayout.initializeApp` uses the action, so the router guard's profile read serves the layout
instead of a second identical read.

On a loopback dev server the removed read is below the run-to-run spread:

| Run | Fresh navigation (ms) | Cached return (ms) | Full profile reads |
| --- | --- | --- | --- |
| Baseline | 1171 | 98 | 2 |
| After | 1216 | 101 | 1 |

The demonstrable result is one fewer full-profile request before first render, not a resolved
latency win at this sample count. On the installed Android emulator A/B, the candidate also read
fewer full profiles (10–11 vs 14 per reload) but did not show a resolved time-to-messages win.

### 2. Early routed-channel prefetch

`useChatStore.prefetchRoutedChannel(routeType, channelId?)` starts the routed text channel's newest
page while the layout is still initializing. It does nothing unless the route is
`server-channel`, the id is a loaded channel of type `0`, and the structure already knows the
channel. It calls the existing `prefetchChannelMessages`, which loads the newest page with the
caller's JWT, writes only `messageCache`, and registers the pending load so the channel view's
`fetchMessages` reuses it.

`BaseLayout` calls it after `initializeUserEnvironment`, before the profile read and
`userData.initialize` that gate first render, and does not await it. The mount gate, permission,
block and mute reads, and social readiness are untouched.

Synthetic slow-mobile result (150 ms RTT, 1.6 Mbps, 4x CPU, HTTP/1.1 local gateway):

| Case | Control | After | Difference |
| --- | --- | --- | --- |
| Fresh navigation to all seeded texts | 13 535 ms | 12 739 ms | −796 ms (−5.9 %) |
| `get_message_page` start | 12 611 ms | 11 570 ms | −1 041 ms |
| `get_message_page` end | 13 200 ms | 11 790 ms | −1 410 ms |
| Warm relaunch to texts | 6 406 ms | 5 890 ms | −516 ms (−8.0 %) |

The synthetic rig serialises requests through a six-connection HTTP/1.1 gateway, so most of the
saving is removed queueing behind the boot fan-out. The roughly 800 ms synthetic saving is not
claimed as a real staging or production win; a multiplexed HTTP/3 edge should benefit less. The
live branch profile was taken before this change and was not re-shot.

The prefetch only helps the channel named by the route. A route that redirects to a default
channel, or a channel outside the restored structure, starts nothing.

### 3. Auth restore seed: one fewer profile read

The session-restore suspension check already read the profile row by auth user id. It now selects
`id, is_suspended` and hands the id to `authContextService.seedProfileId(authUserId, profileId)`.
`AuthContextService` still calls and awaits `supabase.auth.getUser()`; the seed is used at most
once, only when that server answer is the same auth user id, and `clearCache()` drops it on sign-out
or user change. A suspended account seeds nothing.

This removes one duplicate profile read from the restore chain without removing the server-side
identity validation, MFA/AAL check, suspension query, or any block/mute/permission read.

On a physical phone over the constrained link:

| | Baseline | Candidate |
| --- | --- | --- |
| Restore chain start → last restore request end (median) | 187 ms | 142 ms |
| Round trips in that chain | 4 | 3 |
| First visible message (median) | 1392 ms | 1324 ms |
| FCP control (median) | 798 ms | 688 ms |

The causal result is the removed round trip (median −45 ms). The first-visible median fell 68 ms,
but the FCP control moved 110 ms in the same direction on a metric this change cannot affect, so
the end-to-end gain is real but below the phone's run-to-run noise and is not claimed as resolved.

### 4. Relationship reads in one wave

`ActivityPub.initialize()` resolved the profile id, awaited the block/mute snapshot, and only then
started the two follow reads and realtime subscriptions. On a constrained link that made the
relationship phase two serial round-trip waves.

`loadBlockingData(profileIdOverride?)` now accepts the profile id `initialize()` already resolved.
`initialize()` starts `loadBlockingData`, `loadFollowCounts`, and `loadFollowedUsers` in one
`Promise.all`, then awaits `setupRealtimeSubscriptions`. Readiness still awaits every step, and
subscriptions still start after the block/mute snapshot so a live block/mute broadcast cannot be
overwritten by the snapshot's Set replacement.

Physical phone, 150 ms / 1.6 Mbps, in-place reloads, CPU unthrottled:

| Arm | n | Ready (median, range) | Relationship wave | `follows` start − `blocks` end |
| --- | --- | --- | --- | --- |
| Baseline | 4 | 3510 (3390–3524) | 504 (459–506) | +45.5 (+34…+49) |
| Candidate | 4 | 3260.5 (3052–3269) | 266.5 (223–274) | −264 (−274…−211) |
| Control (baseline restored) | 2 | 3460.5 (3383–3538) | 489.5 (487–492) | +44.5 (+42…+47) |

The candidate ready range is below both the baseline and the control ranges, and the control shows
no downward drift. The relationship wave starts at roughly the same point, but `follows` starts
211–274 ms before the block/mute snapshot ends instead of 34–49 ms after it. The block/mute requests
themselves run slightly longer under the extra concurrency, which the overlap more than pays for.
This is a client-side scheduling change: the server queries, their RLS, and the request count are
unchanged.

## Account-switch correctness

The one-wave change exposed an older race: an `initialize()` already in flight for account A could
write after `resetUserRelationshipState()` and overwrite account B's sets, counts, initialized
marker, or subscriptions. The same race now applied to the block/mute snapshot as well as the
follow reads.

The fix is a small module epoch in `useActivityPub`, bumped by `resetUserRelationshipState()`:

- Each relationship read captures the epoch before it awaits and drops its response if the epoch
  changed. This covers `loadBlockedUsers`, `loadMutedUsers`, `loadFollowedUsers` (including its
  fallback), and `loadFollowCounts`, not only the final `initialize()` flag.
- `initialize()` checks the epoch after resolving the profile id, after the read wave, before
  subscribing, and before setting the initialized profile id. Its `finally` clears the module init
  promise only when its own epoch is still current, so an old completion cannot clear the next
  account's in-flight promise.
- `setupRealtimeSubscriptions` checks the epoch after its dynamic import, so a reset during setup
  cannot connect or register the old account's channel.

The chat prefetch had a related window. `clearAllCaches()` now bumps a module cache epoch and clears
`pendingPrefetch`. A prefetch captures the epoch and `serverChannelStore.currentUserId` when it
starts; it drops its page if either changed. Its `finally` deletes the pending entry only when that
entry is still its own promise, so an old completion cannot delete the next account's prefetch for
the same channel. This covers the account-switch window where the chat caches are cleared before
the structure store's `currentUserId` is reset.

Tests added or extended:

- `src/stores/__tests__/useActivityPub.initialize.test.ts`: A's delayed reads, reset, B completes,
  then A resolves; B's sets, counts, initialized state, and subscription are unchanged. A second
  case holds B's setup open while A finishes, proving the old `finally` does not clear B's promise.
  A third case resets while subscription setup is awaiting its import and asserts no old connect.
- `src/stores/__tests__/useChat.routedPrefetch.test.ts`: an old prefetch is pending when
  `clearAllCaches` runs with the structure id still unchanged; B's prefetch for the same channel
  starts instead of waiting, the old response neither caches nor deletes B's pending entry, and the
  B view then reuses B's load.

No authentication trust policy, MFA, suspension, permission, or RLS behavior was weakened.

## Favicon badge: separate pull request

An installed-PWA emulator run produced a 42.4 s main-thread stall after first contentful paint.
The V8 profile put 21.5 s and 25.9 s of native self time in `canvas.toDataURL`; the GPU process
exited at the end of the task. The only startup `toDataURL` caller on that route was the favicon
badge (`updateFaviconBadge` → `loadImage` → `drawBadge`).

The badge renders through asynchronous `canvas.toBlob` plus an object URL, with a render token so
a stale export cannot overwrite a newer count or a newly applied instance icon. The old badge URL
is revoked when replaced or when the count returns to zero. A missing context or null blob leaves
the favicon untouched.

The badge change is not part of this branch or its pull request; it is committed on its own
branch, with the badge's own focused test, so it can be reviewed and reverted independently. Its
measurements are kept here because the startup investigation produced them.

Three traced warm reloads on the same emulator showed zero `toDataURL` self time, 3–5 ms of
`toBlob` self time, and no GPU-process exit in `adb logcat`. The healthy-run envelope was unchanged,
so no normal startup timing win is claimed. This removes the blocking readback class; it does not
make the normal path faster, and an asynchronous export still uses the GPU.

## Negative experiments

- **Shared UI chunks deferred from the entry.** Deferring `PublicServers` and
  `JoinFederatedServer` moved about 36.7 KB gzip out of the entry, but the chat route still fetched
  those shared modules. Requests rose from 325 to 350 and fresh navigation regressed from 13 503 ms
  to 13 886 ms. They were left eager.
- **CORS preflight max-age.** Adding `Access-Control-Max-Age` on the staging gateway did not reduce
  preflights (still 64–69 vs 75–80), and the B/A2 difference was inside the phone's drift. The
  header was rolled back.
- **Profile and presence in parallel with the structure read.** This was about 400 ms slower to the
  first message (median 3674 ms vs 3261 ms, disjoint ranges) on the constrained phone link. The
  prefetched history request took about three times longer under the extra concurrency. Reverted.
- **Warm-up scheduling behind the routed page.** Holding the post-init warm-up until the prefetch
  resolved changed nothing: median 3474.5 ms vs 3477.5 ms, while a later baseline control measured
  3360.5 ms, larger than the difference. Reverted.
- **Request-priority changes.** Priority experiments were reverted and are not claimed as a fix.

## Limits and non-claims

- The browser timings are from a development or preview server and synthetic emulation. Absolute
  milliseconds move with host load, Chrome version, and the local gateway. The phase ordering and
  the request-count effects are the transferable results.
- The phone measurements are one device, one account, one channel route. The relationship result
  has a re-measured baseline control; the auth-restore end-to-end number is below the phone's noise.
- The installed-PWA measurements are from an emulator, not a phone. Its absolute milliseconds are
  not phone latency, and the 42 s stall is an emulator GPU event plus a synchronous readback, not a
  claim that production phones stalled for 42 s.
- The early prefetch saves time on the synthetic HTTP/1.1 gateway; the roughly 800 ms figure is not
  a real staging win. No production deployment or merge is claimed.
- The entry-bundle and shared-chunk numbers did not produce a resolved startup win.
- The existing full-suite review passed 809 tests across 91 files. This note's additions are covered
  by the focused ActivityPub and chat prefetch tests; the full suite was not repeated here.

## Privacy

This public note contains no raw traces, HAR files, cookies, storage, message text, account
identifiers, private network addresses, host names, device serials, container or image identifiers,
debug endpoints, or home paths. A private copy of the longer working note is kept outside the
repository with directory mode `0700` and file mode `0600`; it is not part of this repository.

## Final validation (staging backport)

The retained changes were revisited for account-switch safety. A relationship read or
initialization that is still in flight when the state is reset now drops its writes,
subscriptions and completion marker (a module epoch). A routed-channel prefetch that is in
flight when the chat caches are cleared does the same, and its cleanup removes only its own
pending entry. These guards add no requests and do not change the wire behaviour.

The final backport was built from the v1.9.4 staging source with the same perf, auth and
relationship patches, plus only those guards, and deployed web-only to staging; all other
services kept their container identities. Local store/layout/auth/favicon regressions passed
737 tests across 84 files, and the type-check was clean. (That staging backport included the
favicon change; this branch carries it in the separate pull request described above.)

A three-reload regression smoke on the installed phone PWA used the same in-place observer and
150 ms link emulation before and after the rollout. Time to the first visible message was
3122–3445 ms before and 3048–3327 ms after: the difference is inside the host/phone noise, so no
startup speedup is claimed. Each run served one consistent entry chunk, the relationship reads
stayed parallel, the first message rendered, and a separate reload reported 182 API responses
(200/204 only), zero JavaScript exceptions and zero console errors. Rollback to the previous
staging image remains available.

This remains a v1.9.4 backport for staging, not a build of the current branch, and not a physical
cold-start or iOS measurement.

## Physical Android manual close/reopen validation

On the same physical Android phone and Brave-installed standalone PWA, the owner dismissed only
Harmony's Recents card and reopened its home-screen icon. No force-stop, cache clearing, or sign-out
was used. Every accepted launch created a new document; Brave's browser process may have stayed
alive. These are normal close/reopen measurements, not process-cold or first-install timings.

The metric starts at Android's observed activity-start event and ends when a message item becomes
visible. The readiness observer attached before messages appeared in all six accepted samples.
Both builds were warmed before their samples, with no synthetic network or CPU throttling.

| Build | Individual launch-to-message samples | Median | Range |
| --- | --- | --- | --- |
| Reviewed staging candidate | 1648.2 / 1647.8 / 1623.8 ms | 1647.8 ms | 1623.8–1648.2 ms |
| Stock staging baseline | 1790.9 / 1693.2 / 1874.3 ms | 1790.9 ms | 1693.2–1874.3 ms |

The candidate median was 143.1 ms (about 8%) lower, with non-overlapping observed ranges. This is
supporting evidence only: three samples per build, candidate first and baseline second, no
reversed-order control, and possible device/network drift. The candidate included both the startup
changes and the separate async-favicon change, so this comparison does not attribute the difference
to an individual fix or establish a favicon speedup. Both builds were v1.9.4 staging backports,
not the newly rebased v1.9.9 branches.

Earlier incomplete recorder attempts are excluded: one stopped during a transient document change,
and another expired before any reopen was captured. Their data was not pooled with this comparison.
The reviewed candidate was restored afterward, its bundle and visible messages verified, and the
owned ADB forward removed. Backend container identities were unchanged.

## Current v1.9.9 production-build acceptance smoke

On 2026-12-06 a disposable copy of the startup branch (`3e31e0fc`) was validated against a
schema-correct ephemeral stack (`harmony_v199_acceptance`, API port 54961) with the built `dist/`
served by `vite preview` on port 54962. The stack was created, seeded and torn down only from that
copy; no other checkout state was touched.

- `e2e/specs/startup-perf.spec.ts` with `STARTUP_PERF=1`: three fresh contexts, an uncached server
  switch and a cached return, with all three seeded lines visible and one full-profile read per
  sample. Medians: 1024 ms fresh navigation, 199 ms uncached switch, 100 ms cached return.
- `playwright.mobile-perf.config.ts` (150 ms RTT, 1.6 Mbps, 4x CPU): medians 12 655 ms fresh,
  1783 ms switch, 168 ms cached return, 5524 ms warm relaunch.
- `dm-blocks`, both `message-content-permissions` cases and `server-last-channel` journeys passed.

The frontend used `get_message_page`, not the legacy multi-query fallback. These are loopback
HTTP/1.1 measurements of the current bundle: a functional smoke, not production or HTTP/3 latency,
and no production deployment is claimed. The e2e stack has no push service, so the preview logged
refused `/push` proxy requests; they caused no startup or journey failure.
