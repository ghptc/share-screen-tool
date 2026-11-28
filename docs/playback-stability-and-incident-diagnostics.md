# Screen Share playback stability and incident diagnostics

This change covers the private Cloudflare player, its Go controller, Steve, and the Worker. The existing LiveKit player has separate quality controls. This work used local fixtures. Production playback and physical Windows or Linux audio were outside local verification.

## Findings and fixes

### Playback

The browser captures the selected display directly into one send-only video transceiver. Outbound RTP goes to Cloudflare Realtime and a separate receiving peer decodes and presents the remote stream. The application has no capture canvas, media processing queue or retransmit queue on this path. The Go controller brokers SDP, readiness and leases. The Worker proxies control traffic. Each video tile retains its element and subscription when focus changes. Hiding a tile suspends its presentation. Sound uses a separate stream and element.

The previous Auto mode changed `contentHint` based on two-second capture cadence samples. Capture cadence is also affected by source content and capture scheduling. The hint could switch independently of Chrome or Firefox congestion control and encoder adaptation. This was a competing input to the encoder. Code inspection found no automatic SDP renegotiation, track replacement or codec reorder in that loop. The older manual FPS change updated both capture constraints and sender parameters. Encoder resets attributable to hint changes were not measured. The verified historical bottleneck was concurrent Chromium software VP8 encoding in a local WebCodecs benchmark. It cannot explain a production incident without matching endpoint measurements. [Prior bench results](video-performance.md)

The Cloudflare player now starts every profile at native source dimensions and a 60 FPS ceiling. **Smooth**, the default, responds to three consecutive five-second samples of CPU or bandwidth pressure or encoder time near the frame budget. **Balanced** requires four samples and uses smaller FPS steps. **High Quality** applies a detail hint and allows a lower cadence floor to preserve fine text. Smooth and Balanced keep the browser’s default content hint. The browser still chooses effective capture and RTP rates and handles short congestion events and late frames. The application changes only the sender FPS ceiling on sustained pressure. It adds no media queue, bitrate cap or permanent downscale. Recovery requires eight measured healthy samples and at least 45 seconds since the last change. Static content and missing counters cannot trigger an upgrade. A rejected automatic parameter write leaves browser adaptation in charge for that share.

The policy applies changes to the existing sender. Capture constraints, the negotiated codec and the subscription stay in place. The pre-share codec preference and capability-based H.264 optimization are preserved. Capability predictions are workload hints. Actual negotiated codec, implementation and acceleration are read from WebRTC reports when available. A stable sender does not guarantee stable delivery or display. Native 1440p remains possible when the source, browser, encoder, network and receiver sustain it. [WebRTC statistics](https://www.w3.org/TR/webrtc-stats/)

### Audio and mixer

| Publisher platform and selection | Expected behavior |
| --- | --- |
| Windows Chrome or Edge, entire monitor | System audio can be offered and requires explicit selection in the picker. Other applications and notifications can be audible. |
| Windows Chrome or Edge, application window | Windows and Chromium build, feature availability and the chosen source affect application loopback. The player requests the window-only option and only accepts the matching Chromium application-track indicator. Unexpected and system-audio tracks are stopped before publication. A browser label is a scope indicator. Listener isolation still needs physical validation. |
| Windows Chrome or Edge, browser tab | Tab audio can be offered for the selected tab. The player checks the returned track and requires the Chromium tab-audio indicator. |
| Linux Firefox | Firefox’s display API supplies video without native capture audio. The existing Linux launcher and manual pairing still handle consented application audio. Launcher unavailable, helper failure, unclaimed pairing and publication/receiver issues are separate stages. |

The picker options express intent and can be ignored. Receiving a live track only establishes that the browser returned a source. The publisher’s UI distinguishes a connected track waiting for signal from observed outbound RTP with nonzero source energy. Viewer telemetry records subscription acknowledgement, receiver mute/end, inbound packets and decoded sample counts when exposed, autoplay outcome and the element’s actual mute and volume. Browser statistics cannot verify what a listener heard or which process generated sound. [Browser compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/MediaDevices.json) · [Chrome window audio picker](https://developer.chrome.com/release-notes/141#windowaudio-for-getdisplaymedia) · [Chromium track-scope indicators](https://chromium.googlesource.com/chromium/src/+/da700746b2ac2ac1c8419250412fceb5bc247ecd/chrome/browser/media/webrtc/desktop_capture_devices_util.cc#337)

A remote publisher appears in **Audio** as soon as the server advertises a screen or its audio publication. A missing track shows the available publisher-side explanation or the current subscription/retry state. An available stream has a 0–100% slider and mute button. Playback is scoped to one element and a room-scoped roster key preserves the listener mix across focus changes, subscription retries and publication replacement. The browser keeps the preference in this tab’s session storage so it also survives a same-tab reload while the controller’s roster keys remain valid. Autoplay blocks can be retried with **Enable audio**. A fresh controller process can assign new roster keys.

A future Windows helper could use WASAPI process-loopback capture where supported. Show the process and child-process scope for approval, bind the short-lived grant to that share, require an explicit start, stop on revocation or window/process mismatch, and keep system loopback separately consented. Microsoft’s sample requires Windows build 20348 or later. A process tree can contain more than one window. A native helper was not added. [Microsoft process loopback sample](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

## Persistence and privacy

| Option | Decision |
| --- | --- |
| Workers Logs and tracing | Enable explicit structured Worker events with invocation logging and tracing disabled. Invocation and trace metadata may carry room and OAuth paths. Log auth, signaling and native-audio transitions. Omit routine successful polls and telemetry uploads. Sample uncorrelated edge outcomes at 5%. |
| Go logs and journald | Use existing controller and Steve stdout with JSON logs. An asynchronous bounded queue delivers browser batches to the controller logger. Use persistent journald with time and disk retention on the origin. |
| D1 or another event store | Defer. Operators can correlate the existing log stores and one browser export. A database would add a second ingestion and cleanup path, credentials and costs. |

The browser polls active peers roughly every ten seconds. The local video sender is also checked halfway between uploads to drive the cadence policy. It holds up to 64 pending events and a 240-event in-memory incident history. One upload can be in flight. Each upload sends at most 12 events, with a five-second timeout and no batch retry. Missing counters, delayed samples and counter resets omit unavailable rates. Per-peer stats failures stay isolated.

The telemetry route is same-origin and POST-only. It checks the room cookie, matching admitted peer, room, lease and latest existing voice proof. The telemetry route does not refresh or extend media authorization or track liveness. It applies a 16 KiB body limit, a schema allowlist, a 30-minute past timestamp window and a five-minute clock-skew allowance. The limiter allows one batch every eight seconds per peer with a burst of three and forty batches per second per controller with a burst of eighty. The 128-batch sink queue drops excess work with 503. Media does not wait on telemetry ingestion and has no database dependency. The request route cannot read diagnostics.

Logs and incident exports use random or keyed opaque IDs, bounded numeric stats and known event/error codes. They omit room URLs, OAuth data, cookies, SDP, candidate addresses, Discord names and IDs, source labels, credentials, device strings, and audio or video content. Browser implementation values are normalized into allowlisted families. The only captured audio activity field in persistent browser metrics indicates whether reported energy increased. A correlation ID links entries and grants no room privileges.

Cloudflare currently lists three days of Free Workers Logs retention and seven on Paid. Its December 1, 2026 pricing moves to shared ingestion/storage allowances with seven-day default retention and 0.5 GB/day Free ingestion. Verify account allowances at release. At 100 active player-hours per day, telemetry adds at most about 36,000 Worker requests per day under steady sampling. Those requests count against the same plan as signaling. At two media flows per active player that is roughly 72,000 origin samples/day before transitions. At an estimated 0.7 KiB per structured event that is about 50 MiB/day or 350 MiB for seven days before journal overhead and compression. At a planning rate of 1,000 explicit Worker records/day and 1 KiB/record, the Worker uses about 1 MiB/day for logs. At that planning volume, incremental observability charges are expected to be zero if account usage stays within its allowances. Paid Observability overages after the switch are listed at $0.25/GB ingested and $0.10/GB-month stored. Worker requests and compute, SFU traffic, and the origin’s disk budget are separate. [Worker pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Workers Logs retention](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) · [Cloudflare Observability pricing](https://developers.cloudflare.com/observability/pricing/)

Use the origin’s existing journal policy if it already persists logs and rotates them within the agreed incident window. Otherwise an origin administrator can provision the following settings at the next approved maintenance window. These settings apply to the host’s system journal and require checking other service retention needs first. Journald removes archived files automatically, so file rotation and shared disk pressure affect effective history. [journald settings and retention](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html)

```ini
[Journal]
Storage=persistent
MaxRetentionSec=7day
MaxFileSec=1day
SystemMaxUse=512M
```

## Internal incident report

In **Quality**, choose **Export incident diagnostics**. A player that has lost authorization or expired still offers the export on the same tab. Share the JSON through the internal support channel before reload. It contains an incident summary, timestamped raw counters, a player ID, and room/session IDs when available. The summary is a heuristic and flags likely stages when the browser supplies enough counters. For forward-path issues use both publisher and viewer exports in the same UTC window. For immediate tests the Quality panel also provides the existing on-demand 30-second measurement and per-peer detail.

Operators can extract a time-bounded controller timeline on the origin. Store any exported logs in the incident’s restricted directory. Steve’s initial proof has the matching `voice_correlation` and its reconnect events are available in the same window. In Workers Observability, filter by `session_correlation` or the request ID from the browser/server event. Use the `media` ID to match a publisher’s track with subscriptions from other admitted sessions. The `flow` ID identifies one browser peer attempt. A new flow on the same media ID indicates a subscription replacement. Room diagnostic IDs are scoped to the controller process.

```sh
journalctl --user -u screen-share-controller.service --since "$incident_start" --until "$incident_end" -o cat |
  jq -Rc --arg id "$session_correlation" 'fromjson? | select(.session_correlation == $id)'
journalctl --user -u screen-share-bot.service --since "$incident_start" --until "$incident_end" -o cat |
  jq -Rc --arg id "$voice_correlation" 'fromjson? | select(.voice_correlation == $id or .msg == "discord_gateway")'
```

| Question | Evidence |
| --- | --- |
| Where did FPS drop? | Compare capture, encoded, outbound RTP, inbound RTP, decoded and displayed FPS for overlapping windows. Compare native/encoded/decoded sizes, encode/decode time, quality-limitation duration, bitrate, RTT, loss, jitter, packet-send delay, receiver jitter-buffer residence, frame drops/freezes and foreground/paused state. A receiver gap can be transport or forwarding. Assigning it to Cloudflare requires provider-side evidence. RTT is per SFU leg. |
| How much latency? | Use estimated receiver `captureToDisplay` when the browser provides capture time and expected display time on a video-frame callback. Missing metadata leaves latency unknown. For physical display latency, use a simultaneous source/receiver clock pattern and an external high-speed recording kept outside logs. Buffer residence and packet-send delay are component estimates. |
| Why was audio unavailable? | Follow the capture request, chosen surface, returned/live/muted counts, scope indicator and audio reason. For Linux follow the separate helper state. Match audio publish/ready and subscribe/answer by media ID. |
| Why was a published track inaudible? | Compare sender signal activity, receiver packets and sample/concealment counters, track mute status, autoplay result, and the viewer’s actual element volume/mute. Confirm real audibility separately. |
| Why was the slider absent? | Look for the publisher reason, pending or failed subscription, or an ended receiver. A delivered audio stream exposes controls even when video is delayed. Match the audio or parent video media ID. |
| Did the player reconnect or lose access? | Use player disconnect/recovery and new flow IDs. Check join/renewal and lease/voice events in the controller, initial voice proof in Steve, and the matching Worker request. |

Sample code legends are zero-based. Codecs are VP8, VP9, H.264, AV1, H.265, Opus. Implementations are OpenH264, libvpx, dav1d, libaom, VideoToolbox, Media Foundation, VA-API, other. Limitations are none, CPU, bandwidth, other. Browser families are other, Chromium, Edge, Firefox, Safari. Platform families are other, Windows, Linux. Missing values are omitted.

## Local evidence and remaining unknowns

The offline browser comparison used two headless Chromium instances and the same Pion RTP loopback fixture. The previous build came from repository revision `bd693b3`. The deployed Worker version was not queried. The source was a generated 320 × 180 canvas at 10 FPS, with VP8 forced for both builds and a binary clock marker painted into each frame. The reported latency runs from painting the marker to the receiving browser’s expected presentation time on the same host. It includes capture/encode/transport/decode but excludes physical display scanout. Each row is one 12-second run with results for both receivers.

| Build | Capture / encode / send / receive / decode FPS | Displayed FPS | Dropped frames / freezes | P95 presentation gap | P95 marker-to-display |
| --- | --- | --- | --- | --- | --- |
| Repository baseline | 10 at every stage on both peers | 9.92 / 9.92 | 1 and 1 drops, 0 freezes | 100 / 100 ms | 129 / 113 ms |
| Candidate | 10 at every stage on both peers | 10.00 / 10.00 | 0 drops, 0 freezes | 133 / 133 ms | 46 / 46 ms |

Both runs passed the fixture’s pacing and latency bounds. The candidate’s gap was larger even though its marker latency was lower in this pair of runs. The sample size and synthetic workload do not establish a consistent improvement. Both 1080p/60-target runs connected through this relay and received RTP bytes, but neither decoded a frame before the 16-second timeout. The fixture therefore leaves the 1080p target unverified. The low-resolution Chromium and Firefox loopback smoke also verified stop and voice-departure cleanup without native audio. Physical capture, production SFU forwarding, 1080p60 and 1440p display pacing, audio isolation, real-world latency and the reported freeze root cause still require the checklist below.

Local verification passed frontend type checking, 174 Vitest tests, both production frontend builds, the backend Go suite, separate controller and Steve builds, eight Worker tests and a Worker dry-run bundle. The frontend builds retain Vite’s chunk-size advisory. Journal rotation and hosted Worker log metadata require verification at rollout.

Run the video-only loopback comparison after building the frontend. The optional `1080` workload reports stage counters on failure. For the baseline, set `WHITERUN_SFU_TEST_DIST` to a separately built `bd693b3` frontend and `WHITERUN_SFU_TEST_LEGACY=1`.

```sh
npm --prefix frontend run build
WHITERUN_SFU_MEDIA_TEST=loopback WHITERUN_SFU_TEST_PLAYBACK=320 \
  go -C backend test ./internal/rooms -run '^TestTwoBrowserMedia$' -count=1 -v
WHITERUN_SFU_MEDIA_TEST=loopback E2E_BROWSER=firefox \
  go -C backend test ./internal/rooms -run '^TestTwoBrowserMedia$' -count=1
```

## Future rollout and rollback

1. Record the current Worker version with its matching player assets and the installed controller/bot binaries. Capture real baseline incident metrics before changing the pilot. Keep the existing VPC binding, origin settings, Discord credentials, admission and SFU ownership state. Regenerate the ignored Worker config with the existing binding and verify the observability settings in it.
2. Build the player with `npm --prefix frontend run build:player`. Build the controller and Steve from the same revision with `go -C backend build -o /tmp/screen-share-controller ./cmd/server` and `go -C backend build -o /tmp/screen-share-bot ./cmd/discord-bot`. Run the local suites and the Worker dry-run against the pilot config. Use a planned maintenance window and the existing unit names to install matching origin binaries, allow the old controller/watchdog to drain, and check origin health. Changing the controller process can interrupt admitted sessions and assign new diagnostic room/roster IDs.
3. Stage the reviewed Worker version and its assets, then authorize promotion using the existing versioned rollout commands. Verify signed-out and wrong-channel denials and test one pilot room before using it for ordinary sessions. Check log retention and correlation against one approved pilot incident. [Versioned rollout](cloudflare-private-player.md) · [Origin deployment and rollback](screen-share-migration.md)
4. Roll back the Worker and matched assets to the recorded version first if the player regresses. Reload affected clients. If the origin regresses, restore the recorded matched binaries with the established service rollback procedure. Allow outstanding media cleanup and keep the same private state directory and credentials. Older clients can use the new controller, and if new-client telemetry encounters an older route it stops uploading after 404. During a mixed deployment publisher reason propagation can be absent.

## Real-world acceptance checklist

- Compare the recorded production baseline and candidate on the same approved Cloudflare room configuration. Use a 60 Hz or faster visible receiver, separate machines, known active desktop content and comparable networks. Warm up, then capture overlapping 30-second samples. Test one publisher and two concurrent publishers, grid, focus, fullscreen, and foreground return. Target about 60 FPS through display at 1080p with no new freezes on capable setups. Repeat at 1440p. Check static small text at native size.
- Repeat under controlled uplink contention and encoder load. Check profile transitions and restoration, displayed gap distribution, delay versus baseline, and unchanged codec/track/subscription identity during automatic changes. Inspect actual H.264 implementation and compare Browser default when indicated. Missing acceleration, missing stage counters and SFU-forwarder gaps remain separate findings.
- On Windows Chrome and Edge, test tab, monitor and window selection with and without the offered audio checkbox. Use ordinary existing audio and a second unrelated application to verify isolation. Record exact browser and OS builds in the restricted test notes. Verify unsupported and declined cases keep video active and show the specific mixer reason.
- On Linux Firefox verify native browser audio is reported unavailable, then use the existing consented launcher and manual pairing separately. Confirm helper absent, idle source, ready, and stopped/expired outcomes independently. Confirm listener-side packet/sample activity, audibility, autoplay recovery, correct per-publisher mute and volume, and persistence after focus changes and reconnects. Keep current OS routing.
- Test voice departure and temporary authority loss, player export after authorization loss, malformed/rate-limited telemetry, and controller log backpressure. Compare matching Worker/controller/Steve records during the retention window. Confirm the media path keeps running when ingestion is unavailable.

## File map

- Playback and capture policy live in `frontend/src/CloudflareStage.tsx`, `playbackPolicy.ts`, `displayAudio.ts` and the existing peer, quality and native-audio components.
- Browser sampling, incident export and entry failures are in `frontend/src/sessionDiagnostics.ts`, `mediaStats.ts` and `App.tsx`.
- Controller intake and state changes are in `backend/internal/rooms/telemetry.go`, `cloudflare.go`, `cloudflare_state.go`, `discord.go` and `native.go`. Auth, Steve and health events extend the existing Go entrypoints and Discord package.
- Edge allowlists and logs are in `deploy/worker/worker.mjs` and `wrangler.json`. Frontend and Go tests cover the media policy/mixer and the telemetry route. The Worker proxy suite covers forwarding and origin isolation.
