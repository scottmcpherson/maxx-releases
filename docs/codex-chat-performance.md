# Codex Chat Performance Plan

Date: 2026-08-24
Status: proposed; Codex and Claude investigations cross-referenced; no
implementation changes made

## Goal

Make large chat views remain responsive and memory-bounded when a primary agent
and several subagents generate high-rate text, tool updates, command output, and
image artifacts. The design must preserve all user and provider data while
preventing a pathological thread from freezing the renderer, entering a crash
loop, or making typing and scrolling feel sluggish.

This plan is based on a read-only investigation of the Codex session
`01a0303f-b672-7b63-882e-02b815f32d85`, shown in Maxx as **Agent coding
challenge tournament**, plus the current renderer, runtime, persistence, and
artifact-loading code paths. It has also been cross-referenced with the
independent live-runtime investigation in `docs/claude-chat-performance.md`.
The investigations agree on the structural causes and priority fixes; count,
frequency, and byte-accounting differences are resolved below.

## Executive finding

The pending scroll and artifact fixes are useful, but they do not completely
solve the performance problem. The dominant failure mode is the number and
scope of state updates:

```text
provider patch
  -> append another durable runtime event
  -> clone the workspace/project/thread hierarchy
  -> notify every workspace subscriber
  -> rebuild and sort the selected timeline when its thread changed
  -> reconcile the full transcript and adjacent workspace-derived UI
```

Subagent events also replace the global workspace object. As a result, child
traffic can rerender the parent chat even when the parent thread has not
changed. At the rates observed in the target session, this work can be
scheduled much faster than the renderer can produce frames.

The long-term fix is to distinguish the lossless provider/audit stream from a
small, mutable presentation projection. The renderer should receive bounded,
batched updates to stable presentation entities and subscribe only to the
selected thread. The transcript must also use a virtualized or sliding paged
window so mounted React rows, DOM nodes, effects, and decoded media remain
hard-bounded regardless of total history length.

## Evidence from the target session

### Raw provider session

- 8,530,249 bytes across 857 JSONL records.
- 540 response items and 313 event messages.
- Ten unique PNG screenshots were present twice in provider records: once as
  MCP image output and once as an input image returned to the model.
- The unique compressed image payloads total approximately 3.13 MB. Counting
  both inline occurrences, the strings account for approximately 6.26 MB of
  the 8.53 MB raw rollout.

This duplication belongs to the provider/audit record. Maxx should not copy it
into its presentation store.

### Persisted Maxx projection

| Scope | Runtime events | Other characteristics |
| --- | ---: | --- |
| Parent thread | 4,017 | 2 turns, 4 messages, 5 delegations |
| Parent plus five delegated children | 28,581 | Each child has 4,550–5,005 events |
| Whole inspected workspace | 28,634 | 7 threads, 29 messages |

The compact workspace JSON is approximately 15.2 MB and the pretty-printed file
is approximately 24.1 MB.

The Claude investigation reported approximately 24,600 workspace runtime
events, but that estimate is inconsistent with the parent and five child counts
in the same report. The exact inspected projection count is 28,634 and should
be used for the fixture. Counts remain snapshot-specific if a live workspace
continues changing.

The parent thread contains:

- 3,191 `assistant.text.delta` events representing only 13,975 characters.
- At most 16 characters in any one assistant delta.
- 421 command events representing 39 distinct command items.
- One command item updated 112 times.
- 194 usage events that ultimately paint no UI.
- 134 distinct command/tool item identities.
- Only 17 visible assistant text blocks after timeline folding.

The current projection creates approximately 369 parent row objects. Many are
later suppressed: 194 are invisible usage records and 72 are managed-agent
control items. They still participate in ordering, projection, row creation,
and render-loop traversal.

### Event rate

- One 23-second parent turn emitted 1,208 events: 52.4 events per second.
- Across the parent and five child threads, the maximum observed one-second
  bucket contained 215 events.
- The 90th percentile active second contained 54 events.
- 440 active seconds contained more than 30 events and 82 contained more than
  60 events.

A store update and transcript reconciliation per event cannot maintain a
responsive 60 Hz interface under these bursts.

### Images

Maxx correctly persisted artifact references rather than inline `data:image`
content. The inspected workspace contained no inline image data.

The parent/delegation history references 12 distinct PNG screenshots. Each is
1218×1396 pixels and 120–492 KB compressed. A decoded 32-bit pixel buffer is
approximately 6.8 MB per screenshot, or roughly 82 MB for all 12 before GPU,
base64-string, DOM, and duplicate-surface overhead.

The current artifact components request and decode images as soon as they are
mounted. They do not use viewport gating, thumbnail variants, decode
concurrency limits, or revocable blob URLs.

### Full-workspace costs

An isolated read-only benchmark of the inspected workspace measured:

| Operation | Average time |
| --- | ---: |
| JSON parse | 26 ms |
| Compact JSON stringify | 21 ms |
| Structured clone | 33 ms |

These measurements are not an Electron profile, but each operation alone
exceeds a 16.7 ms frame budget. A full snapshot crosses several such allocation
and serialization boundaries.

### Independent live-renderer measurements

The Claude investigation adds a useful single-snapshot runtime baseline:

| Measurement | Observed value |
| --- | ---: |
| Idle renderer RSS | 730 MB |
| Main process / Rust sidecar RSS | 245 MB / 309 MB |
| Parent presentation | 362 timeline items, 369 rows, 925 DOM elements |
| `buildTimeline` over 4,017 events | 2–3 ms |
| Isolated reduce-and-rebuild simulation | Approximately 1 ms per event |
| Full timeline server render | 106 ms |

These values corroborate the pressure model but are not yet pass/fail budgets.
They combine baseline application cost with thread cost, and the isolated
benchmarks omit React commit, layout, image decode, IPC, and garbage collection.
At the observed 215-event/second peak, even the isolated per-event work exceeds
the available main-thread time before those omitted costs are included.

The live parent view used a direct `rows.map(...)` with no virtualizer or
memoized row boundary. Although 369 rows and 925 DOM elements were still
renderable, the implementation had no hard ceiling preventing thousands of
mounted rows as a presentation grows.

### Preserve the real regression corpus

The session that exposed the problem is itself a required regression corpus,
not merely inspiration for a generated load test. The currently verified source
inventory is:

- Provider session `01a0303f-b672-7b63-882e-02b815f32d85`: 8,530,249 bytes and
  857 JSONL records.
- Maxx parent thread `96f2e942-0b18-45c1-9848-d26a498a9558`: 4,017 runtime
  events, four messages, and five delegations.
- Five linked child threads: 24,564 runtime events.
- Complete family: 28,581 runtime events.
- Twelve referenced PNG artifacts, all currently present, totaling 2,784,811
  compressed bytes.

Capture this corpus before Phase 1 in two forms:

1. A byte-for-byte, access-controlled archive containing the raw provider
   rollout, the extracted Maxx parent/child family, the 12 referenced artifacts,
   and a manifest of sizes and SHA-256 hashes. Store it outside live Maxx user
   data and ordinary development cleanup paths, with a second backed-up copy.
2. A Git-tracked deterministic test corpus derived from that archive. Commit the
   full corpus only after a privacy and secret review. If the unredacted content
   is not appropriate for source control, replace private strings, paths, and
   pixels deterministically while preserving event kinds, IDs, ordering,
   timing, text/line/markup shape, payload sizes, artifact dimensions, and
   compressed-size distribution.

Tests must never use the mutable live workspace or provider-session path. Each
test verifies the source manifest, copies the tracked fixture into an isolated
temporary workspace, runs against that copy, and verifies afterward that the
fixture hashes did not change. CI must fail if any family thread, event range,
or referenced artifact disappears. Storage migration and compaction tests must
also prove that the captured source remains byte-identical.

## Current code-path findings

### Global workspace invalidation

`reduceRuntimeEvent` immutably clones the workspace hierarchy and appends to a
thread event array for every event. `ThreadView`, `Sidebar`, `SidePanel`, and
other large components subscribe to `state.workspace` rather than a narrow
thread or metadata selector.

Event deduplication also performs a linear `.some()` scan before every append,
followed by a full event-array copy. Over a long streaming turn this is O(n^2)
work. A per-thread `Set<eventID>` should make live-path deduplication O(1), with
the durable event order held separately.

When a child agent streams an event, the selected parent thread object may
remain referentially stable, but its parent components still rerender because
the workspace and project objects changed. `ThreadTimeline` is not memoized,
and several props are recreated by the parent, so its complete row loop is
entered again.

### Repeated whole-history projection

When the selected thread itself changes, `buildTimeline` groups and sorts the
entire runtime event history, folds patches into presentation items, finalizes
terminal state, and filters duplicate artifacts. `buildRows` then traverses
events again, merges messages/delegations, and sorts rows.

Other surfaces repeat related scans. The context summary filters command and
file events and derives subagent counts; the subagent activity view builds
agent runs by ordering events again.

### Patch events are stored as presentation history

Assistant character deltas, command-output deltas, usage notifications, and
state transitions are persisted as independent `ProviderRuntimeEvent` values.
The renderer later reconstructs the much smaller logical state on every
render. The 28,581-event family represents only a small number of messages,
commands, tools, agents, and image artifacts.

The existing 5,000-event retention policy bounds record count but does not
coalesce patches. Several child threads therefore sit at the limit while still
containing thousands of tiny deltas.

### Full snapshots and saves

`workspace_snapshot` clones the complete workspace. A delegation update causes
the frontend to request a fresh complete snapshot rather than applying the
small delegation envelope it already received.

At turn completion, the runtime clones the workspace, persistence clones it
again, normalizes and compacts every thread, pretty-serializes the entire
document, writes a shared temporary file, and renames it. Multiple delegated
turns can finish close together, so persistence should be serialized and
coalesced rather than allowing overlapping full-workspace saves.

Delegation updates are emitted for delegation creation, follow-up, cancellation,
terminal outcome, and reconciliation. They are not emitted for every child text
or tool patch. Each one still causes a full frontend refresh, making it a large
allocation and rerender spike, but the much higher-frequency per-runtime-event
workspace invalidation is the primary streaming cost.

### Image lifetime

Artifact reads return base64 to JavaScript, which is converted into a data URL.
This retains encoded bytes in JavaScript strings and decoded pixels in Chromium.
All mounted historical artifact images initiate this process immediately.

### Crash attribution is incomplete

The Electron main window logs `render-process-gone` reason and exit code to
stderr, then reloads. There was no matching post-session macOS crash report for
the inspected thread, so the historical crashes cannot be conclusively labeled
as out-of-memory failures. The event flood, allocation pattern, and eager image
decode are proven pressure sources; their exact contribution to each renderer
exit remains an inference.

### Nonvisual rows also cause a correctness bug

The current byline-anchor pass treats some nonvisual events, including `usage`,
as rows that render. `ActivityCard` later returns `null` for those rows. If such
a row becomes a turn's selected anchor, the agent byline can be dropped for the
whole turn. Filtering nonpainting events before row construction fixes both the
wasted work and this correctness failure.

## Assessment of existing pending fixes

The current working tree already contains several relevant mitigations:

- Replacing `use-stick-to-bottom` with guarded native scrolling removes a
  library-driven resize/update feedback path.
- Persisting browser artifact references prevents inline screenshot base64 from
  entering `workspace.json`.
- Timeline-level artifact deduplication reduces duplicate image rendering.
- Media failure caching prevents repeatedly hammering a missing artifact.

These changes should remain, subject to ordinary review and testing. They do
not address per-event global workspace updates, patch-event accumulation,
full-workspace snapshotting, eager image decoding, or unbounded transcript
mounting.

## Cross-reference conclusion

The Claude and Codex investigations independently identify the same primary
architecture problem: lossless provider patches, durable workspace storage, and
the React presentation model currently share one update boundary. The Claude
report contributes live process, DOM, and render measurements plus several
local cleanup opportunities. This plan contributes exact family-wide event
rates and image dimensions, stricter data-preservation requirements, bounded
resource acceptance criteria, and a phased migration path.

The combined recommendation is therefore not to choose between batching,
normalization, virtualization, or storage changes. Apply them in layers:

1. First isolate and batch the presentation update path.
2. Then bound mounted history and decoded media.
3. Then remove transcript data from the monolithic workspace persistence
   boundary.
4. Gate every layer with crash telemetry, deterministic replay, and exact
   content-preservation checks.

## Proposed architecture

### 1. Separate the audit stream from the presentation projection

Keep the provider JSONL or an equivalent lossless audit log untouched. Build a
thread-scoped presentation model containing stable entities:

```text
ThreadPresentation
  messages / assistant blocks
  activity items keyed by turn + item ID
  agent runs keyed by agent/delegation ID
  latest usage and session status per turn
  durable artifact references
  terminal state
```

Apply provider events as patches to this projection:

| Incoming event | Projection behavior |
| --- | --- |
| Assistant text delta | Append to the active assistant block |
| Command/tool output delta | Update the existing item by stable item ID |
| Command/tool completion | Finalize that item in place |
| Agent status/output | Update the agent by stable agent/delegation ID |
| Usage | Replace latest usage for the turn; do not create a row |
| Session status | Replace latest status for the turn |
| Artifact | Add the durable reference once by artifact ID |
| Turn terminal | Finalize live blocks and persist the projection |

Interleaving must remain exact. If assistant text resumes after a tool, create a
new stable assistant block anchored after that tool instead of flattening the
whole turn into one message.

The live path may incrementally apply append-only events, but it must not rely
only on `(lastEventCount, items)`. Cold loads, reconciliation snapshots, event
replacement, or late/out-of-order delivery must trigger a deterministic ordered
rebuild from the lossless source or checkpoint.

### 2. Batch live renderer delivery

Do not dispatch one Zustand update per provider patch. Accumulate thread-local
patches and flush at most once per animation frame or every 25–50 ms. Terminal,
approval, failure, and user-input events may force an immediate flush.

This establishes a hard upper bound on React update frequency while preserving
the full text and final command/tool state.

### 3. Normalize frontend state by thread

Replace broad workspace subscriptions with selectors for:

- Selected thread metadata.
- Selected thread presentation revision.
- Selected thread messages/rows.
- Small parent-facing subagent summaries.
- Workspace catalog/settings data.

Keep an event-ID set with each live thread projection so duplicate delivery is
discarded without scanning the complete retained history.

A child event should update only its child presentation and a compact parent
agent-status record. It must not rerender the parent transcript.

As an interim layer, memoize `ThreadTimeline` and row components, stabilize
callbacks and maps, and filter nonvisual events before row creation. Memoization
is not a substitute for batching and state isolation.

### 4. Split transcript persistence from workspace metadata

Keep `workspace.json` or its replacement small: projects, thread catalog,
profiles, settings, and lightweight status. Store transcript projections and
audit data per thread, preferably in an indexed SQLite store or isolated
per-thread files.

Required properties:

- Load the selected thread lazily.
- Page older presentation rows instead of transferring every event.
- Serialize persistence through one writer.
- Coalesce redundant pending saves.
- Use atomic commits and retain a recoverable previous version.
- Do not require a full-workspace snapshot after a delegation update.
- Preserve raw/audit records through migration until the new representation is
  independently verified.

Before that storage split lands, make the existing save path safer: serialize
with a buffered writer without constructing an additional pretty JSON string,
move blocking serialization and file I/O off the async runtime, debounce
redundant saves, and always flush terminal state and shutdown through the single
writer.

### 5. Virtualize and page transcript rendering

Initially expose the newest 100–200 presentation rows. Load older presentation
pages when the user approaches the top while preserving the visual scroll
anchor, but do not leave every loaded page mounted indefinitely.

Maintain a hard mounted-row ceiling with one of these measured implementations:

- A variable-height virtualizer keyed by stable row ID, with overscan and
  explicit scroll-anchor restoration.
- A sliding page window that mounts only the current page and nearby pages,
  evicts distant pages from React, and can rehydrate them without losing data.

The first implementation should choose whichever is simpler with the current
rich, variable-height rows, but the resource bound is mandatory. Plain paging
without eviction is not sufficient because mounted history will grow again as
the user scrolls. Extract memoized row components so unchanged visible rows do
not rerender during streaming. CSS `content-visibility` and
`contain-intrinsic-size` may supplement the window but cannot replace it: they
do not prevent React construction, effects, or mounted-media lifetime.

### 6. Bound image work

- Record artifact width, height, and aspect ratio in metadata.
- Render a fixed-ratio placeholder before bytes are loaded.
- Fetch only within a viewport overscan region.
- Limit concurrent image fetch/decode work to a small number such as 2–4.
- Serve scoped media or revocable blob URLs rather than constructing base64 data
  URLs in component state.
- Generate a display-size thumbnail and load full resolution only on explicit
  inspection.
- Release object URLs and decoded surfaces when rows leave the mounted window.
- Use `loading="lazy"` and `decoding="async"` as secondary browser hints.

### 7. Add performance and crash telemetry

Record lightweight, bounded diagnostics:

- Selected thread ID and presentation revision.
- Incoming, coalesced, and flushed events per second.
- Pending patch-queue depth.
- Projection and React commit duration.
- Mounted row and decoded-image counts.
- Full-workspace or thread-snapshot byte size.
- Renderer `unresponsive` and `render-process-gone` reason/exit code.
- Renderer memory before and after opening/closing a large thread where
  supported.

If the same thread causes repeated renderer exits, reopen it in a recoverable
safe mode with historical pages and media suspended. Show a banner and allow
the user to progressively load content. Never delete or rewrite the thread as a
crash-recovery action.

## Delivery plan

### Phase 0: Freeze behavior and preserve the tournament corpus

1. Create the full-fidelity private archive and checksum manifest described
   above, including all parent/child relationships and referenced artifacts.
2. Review the corpus for credentials, private content, machine-specific paths,
   and sensitive screenshot pixels.
3. Commit either the reviewed corpus or its deterministic structural redaction.
4. Generate and review the current user-visible semantic manifest: ordered rows,
   text/output hashes, bylines, item states, artifacts, interactions, agent
   states, and terminal state.
5. Add a retention test that fails if fixture counts, hashes, relationships, or
   artifact files change unexpectedly.
6. Add a replay command that always works from an isolated temporary copy and
   never writes to the preserved source.

No performance implementation begins until this phase passes. Any deliberate
fixture or semantic-manifest update requires explicit review rather than an
automatic snapshot rewrite.

### Phase 1: Stop event-driven rerender storms

1. Add the stable thread presentation reducer.
2. Add O(1) per-thread event-ID deduplication.
3. Coalesce assistant, command/tool, usage, status, and agent patches.
4. Batch frontend patch delivery.
5. Introduce thread-scoped Zustand selectors.
6. Apply delegation envelopes directly instead of refreshing the workspace.
7. Filter invisible usage and managed control events before timeline rows,
   including the byline-anchor fix.
8. Share the stable presentation result with the agent activity panel and
   coalesce bottom-scroll writes to one animation frame.

This is the highest-value phase and should be validated before changing storage
or adding a virtualizer.

### Phase 2: Virtualize history and bound images

1. Add image dimensions and thumbnail support.
2. Add viewport-gated, concurrency-limited artifact loading using scoped or
   blob URLs.
3. Add newest-first transcript paging with stable scroll anchoring.
4. Add a variable-height virtualizer or sliding page window with a hard mounted
   row/DOM ceiling and off-window eviction.
5. Memoize row boundaries after props and selectors are stable.

### Phase 3: Remove the monolithic workspace boundary

1. Move existing serialization and file I/O off the async runtime and eliminate
   avoidable intermediate JSON allocations.
2. Add a serialized, debounced, coalescing persistence writer.
3. Move transcript presentation/audit records to thread-level storage.
4. Replace full workspace snapshots with catalog and thread APIs.
5. Perform a lossless migration that verifies counts, content hashes, artifact
   references, and terminal state before selecting the new store.

### Phase 4: Reliability gates

1. Add performance marks and renderer-failure telemetry.
2. Add repeated-crash safe mode.
3. Add synthetic and real-fixture stress tests to CI or packaged verification.

## Verification fixture

Use the captured, reviewed derivative of the real tournament session as the
primary compatibility and performance fixture:

- One parent and five delegated child threads.
- Exactly 28,581 captured family runtime events.
- The original per-child histories of 5,005, 5,001, 5,005, 4,550, and 5,003
  events.
- The original 4,017-event parent history, including 3,191 assistant deltas.
- Repeated updates to stable command/tool item IDs.
- All 12 referenced images, preserving 1218×1396 dimensions. The private archive
  preserves original bytes; the tracked manifest records each original byte
  length and hash because aggressive screenshot pixelation intentionally makes
  the committed PNGs much smaller than the originals.
- The captured event timing, including the 215-event/second peak.
- The original parent/child interleaving and completion states.

Supplement it with small synthetic fixtures for edge cases and fast per-commit
feedback, but do not replace the real-derived corpus with a newly generated
lookalike. The semantic manifest must deterministically preserve final messages,
tools, ordering, agent states, terminal states, and artifact IDs so compatibility
can be asserted exactly.

## Automated user-journey compatibility suite

Run these scenarios in an isolated real Electron renderer against both a small
ordinary-chat fixture and the captured tournament-derived fixture. Use stable
row IDs and scroll-container geometry as the primary assertions, with a few
reviewed viewport screenshots as secondary visual evidence. Record results and
failure artifacts without changing the fixture source.

### 1. Sending a message is immediate and positions it at the viewport top

From the bottom of both a short and very long transcript, submit a unique text
message and assert:

- The user bubble appears optimistically on the next render rather than waiting
  for a provider event, workspace refresh, persistence, or history rebuild.
- Click-to-visible latency is recorded. The target is a p95 under 100 ms on the
  dedicated test Mac, with a conservative hard timeout that still fails a
  perceptible delay.
- The new bubble's top edge is aligned within a small tolerance of the transcript
  viewport's visible top edge, leaving the remaining viewport available for the
  response.
- The exact text, attachments, annotations, mentions, and stable row identity
  survive provider acknowledgement and app reload without a duplicate bubble or
  a second scroll jump.

Treat top positioning and latency as separate assertions: the row must end in
the right place even when a timing budget fails, so failures identify whether
the regression is functional, performance-related, or both.

### 2. Switching threads opens at the transcript bottom

Switch between short, long, parent, and child threads and assert that the first
visible transcript frame is already bottom-aligned. The bottom distance
`scrollHeight - scrollTop - clientHeight` must be within a small rounding
tolerance, the newest row must be visible, and the renderer must not briefly
flash the transcript top before performing the initial snap. Repeat after each
thread has a saved non-bottom scroll position; switching threads must still use
the current bottom-on-open behavior unless the product contract is deliberately
changed in a separately reviewed feature.

### 3. Sending and rendering every media class still works

Use fast unit coverage for every supported extension and real Electron fixtures
for each media class and source path:

- Images, including a normal raster attachment, an unsupported-inline HEIC/HEIF
  file presentation, a browser screenshot artifact, provider-generated image
  Markdown, and remote/local resolution paths.
- Audio with playable controls and metadata loading.
- Video with playable controls, metadata loading, and stable dimensions.
- Generic files such as PDF, office documents, text/Markdown, CSV/JSON, and ZIP,
  rendered as durable attachment cards rather than attempted media playback.
- Local attachment IDs, local provider-relative media, remote-host media,
  browser artifact references, and safe HTTP/blob/data sources where supported.

For each representative attachment, assert pending-composer presentation, send
payload identity, immediate appearance in the user bubble, successful load or
playable controls, filename/alt text, persistence after reload, and a clear
non-retrying error state for a deliberately unavailable file. Lazy loading and
virtualization may defer bytes, but must not change the visible result when the
media enters the viewport or is explicitly opened.

### 4. Long-transcript scrolling has no visible jitter

Drive repeatable wheel/trackpad-like input through the tournament transcript
while events and image loads are active. On every animation frame, record
scrollTop, the top visible stable row ID and offset, frame interval, mounted row
count, and React commit markers. Assert:

- The anchor offset changes only by the commanded scroll motion; projection,
  paging, measurement, image decode, and row eviction introduce no unexpected
  jump beyond a small pixel tolerance.
- Prepending or rehydrating older pages preserves the same visible anchor.
- No row is duplicated, omitted, or reordered while traversing the entire
  history in both directions.
- Frame-time and long-task budgets are evaluated on a dedicated Mac runner, and
  the recorded trace and viewport screenshot are retained when they fail.

Geometry invariants are the non-flaky compatibility gate. Frame-rate budgets are
an additional performance gate because shared CI load can affect wall-clock
timing.

### 5. Bottom-pinned streaming continues to auto-scroll

Start exactly at the bottom, replay assistant text, reasoning, tool-output,
agent, and media-height updates, and assert after every renderer flush that the
bottom distance remains within tolerance and the latest streamed content is
visible. The scroll-to-bottom button must remain hidden. Then scroll upward and
assert the complementary behavior: incoming content must not pull the user back
to the bottom or move the current visible anchor.

### 6. The scroll-to-bottom button remains correct

From a bottom-pinned transcript, scroll farther than the at-bottom threshold and
assert that the button appears with its accessible `Scroll to bottom` label.
Click it and assert that the transcript reaches the exact bottom, the newest row
is visible, the button disappears, and subsequent streaming resumes bottom
pinning. Repeat while older pages are virtualized and while an image changes
height so the control is tested against the difficult layouts, not only a static
short chat.

### 7. Subagents continue running and displaying correctly

Combine the captured parent/five-child tournament corpus with deterministic fake
subagent runtimes. Assert that:

- Launch, running, needs-attention, completed, failed, and cancelled states update
  the existing agent row in place without duplicates or reordered transcript
  content.
- Parent-visible status, output, byline, artifacts, attempt count, and linked
  child transcript match the semantic manifest.
- Opening a child transcript, returning to the parent, and switching among active
  children preserve the thread-switch and scrolling contracts above.
- Child-only streaming does not rerender or move the parent transcript except for
  the compact parent-facing agent status that is intended to change.
- Concurrent child completion, persistence, and parent streaming lose no events
  and leave every agent in the correct terminal state after reload.

The runtime-level delegation smoke test proves that child work actually executes;
the Electron journey proves that the same lifecycle remains visible and usable
from the chat UI.

### Automation cadence and evidence

- Run small deterministic versions of all seven journeys on every chat-related
  change.
- Run the full tournament replay, scrolling trace, and media/subagent matrix on
  every performance pull request and before merging each delivery phase.
- Run repeated packaged-app replay and memory cycles nightly on a dedicated Mac.
- On failure, retain the semantic-manifest diff, scroll/frame trace, visible DOM
  summary, viewport screenshot, renderer/main logs, and crash reason.
- Never auto-update compatibility snapshots. A visible behavior change requires
  explicit review separate from a performance-only change.

### Phase 0 implementation status (2026-08-24)

Phase 0 is now implemented without changing chat production behavior:

- The unredacted source archive is checksum-preserved at
  `/Users/scott/Documents/Maxx Test Archives/01a0303f-b672-7b63-882e-02b815f32d85`.
  It contains the extracted six-thread workspace family, original provider
  rollout, all twelve original PNG artifacts, and SHA-256 manifests. The live
  workspace and Codex rollout were not modified or deleted.
- The tracked fixture is
  `apps/desktop/src/test/fixtures/chat-tournament`. Its decoded workspace stays
  above 15 MB and retains all 28,581 runtime events, 26 messages, five
  delegations, parent/child identities, event kinds, artifact IDs, and original
  1218×1396 image dimensions. Letters/digits in private text are shape-masked,
  machine paths are replaced, and screenshot pixels are made unreadable.
- `chatRegressionFixture.test.ts` enforces the compressed-workspace checksum,
  decoded size, exact event-kind counts, family graph, timeline/row key
  uniqueness, redaction rules, and every artifact's checksum and dimensions.
- `verify_chat_regression.mjs` creates a new temporary user-data directory,
  copies the frozen fixture, uses an offline fake provider, and runs a hidden
  real Electron renderer. It tests initial/switch-to-thread bottom alignment,
  the scroll-to-bottom control, pinned and unpinned streaming, long-scroll
  drift, browser-artifact loading, pending and persisted image/audio/video/file
  attachments, optimistic message visibility, duplicate prevention after
  reload, and the parent/five-child subagent UI. It never resumes the captured
  provider session or writes to live Maxx data.
- `.github/workflows/chat-regression.yml` runs the baseline gate on relevant
  macOS pull requests. A failed local journey retains its isolated user-data
  directory and prints the path for diagnosis; successful runs remove only that
  newly-created temporary directory.

Run the complete per-change gate with `pnpm test:chat`. It rebuilds the renderer
and Electron main process, builds the debug runtime, validates the frozen
fixture, and runs the Electron journey. Faster focused commands are:

```sh
pnpm test:chat:fixture
pnpm test:chat:journey
pnpm test:chat:compatibility
pnpm test:chat:performance
pnpm test:chat:strict
```

Baseline mode fails on any unexpected compatibility failure and on regressions
beyond conservative ceilings captured before performance work. It currently
passes while explicitly reporting these existing deficits:

- 2,215 ms send-click-to-visible latency versus the under-100 ms target.
- 434 px sent-message top offset versus the at-most-24 px target.
- 16 px of uncommanded idle scroll drift versus the at-most-1 px target.
- Sent audio/video controls are blocked because attachment data URLs are absent
  from the current `media-src` CSP. Pending UI, persistence, image, generic-file,
  and duplicate-prevention checks pass; this separate compatibility issue is
  frozen rather than silently ignored.

The measured numbers vary slightly by machine, so baseline mode also enforces
non-regression ceilings of 5,000 ms, 600 px, and 32 px respectively. The
compatibility, performance, and strict commands turn the named deficits into
hard failures. As each issue is fixed, remove it from the known list and lower
or delete its captured-baseline ceiling in the same reviewed change.

## Acceptance criteria

### Correctness and preservation

- Final assistant text, tool output, command output, ordering, interleaving,
  agent state, terminal state, and artifact references exactly match the
  lossless source stream.
- No migration or compaction deletes the source/audit data before validation.
- Opening, paging, closing, or crash recovery never mutates transcript content.
- The preserved tournament archive and tracked fixture pass their checksum and
  relationship manifests before and after every replay.
- All tests run from temporary copies; no test writes to live Maxx data, the raw
  provider session, or the preserved fixture source.

### Responsiveness

- Typing remains responsive while replaying the target 215 events/second burst.
- Scrolling remains visually smooth during live subagent activity and image
  loading.
- Parent transcript React commits do not occur for child-only text/tool patches.
- Live UI flush rate remains bounded by the configured frame/time interval.
- No projection, snapshot, or persistence work blocks the renderer for repeated
  long tasks.
- The isolated 1 ms/event and 106 ms full-render baselines materially improve;
  end-to-end replay measurements include React commit, layout, IPC, media, and
  garbage-collection time rather than relying only on reducer benchmarks.

### Bounded resources

- Mounted transcript rows and DOM nodes remain within the virtual or sliding
  page window plus overscan limit even after traversing the complete history.
- Decoded historical images remain within the viewport/overscan concurrency
  limit and are released after leaving the mounted window.
- Initial thread load transfers only catalog data and the newest presentation
  page, not the full workspace or raw event history.
- Memory reaches a stable plateau during a prolonged replay and falls after the
  thread or image page is closed.

### Reliability

- The captured tournament-derived fixture completes without a renderer crash,
  unresponsive event, lost event, duplicate visible item, or broken scroll
  anchor.
- Repeated renderer failure enters safe mode instead of an automatic reload
  loop.
- Full relevant tests, build, packaged smoke, and rendered Electron verification
  pass before handoff.

## Non-goals

- Do not remove or truncate user data to improve rendering performance.
- Do not make provider adapters responsible for React presentation state.
- Do not rely on a higher event-retention ceiling as the fix.
- Do not treat CSS containment, memoization, or a scroll-library swap as a
  substitute for event coalescing, state isolation, and a hard transcript
  window.
- Do not eagerly load every child transcript or full-resolution artifact when
  the parent chat opens.

## Recommended first implementation slice

After Phase 0 has preserved the real corpus and frozen the semantic manifest,
implement Phase 1 against the existing persistence format before beginning the
storage migration. It provides an end-to-end working improvement with the
smallest architectural surface:

1. Reduce raw provider patches into stable presentation items.
2. Flush thread-local presentation changes at a bounded rate.
3. Subscribe the parent transcript only to its own presentation revision.
4. Update delegation state from its existing small event envelope.
5. Replay the captured tournament-derived corpus and measure typing, scrolling,
   commits, memory, and exact semantic-manifest compatibility.

Once this slice works under the target event burst, add bounded image loading
and virtualized or sliding-window history paging, then remove the monolithic
workspace persistence boundary.
