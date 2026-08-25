# Codex Chat Performance Plan

Date: 2026-08-24
Status: Phases 0, 1, 4, and the Phase 5 renderer data boundary implemented
and verified; Phase 2 windowing/media-lifetime slice and first Phase 3
persistence/scoped-reconciliation delivery implemented and verified

## Goal

Make large chat views remain responsive and memory-bounded when a primary agent
and several subagents generate high-rate text, tool updates, command output, and
image artifacts. The design must preserve all user and provider data while
preventing a pathological thread from freezing the renderer, entering a crash
loop, or making typing and scrolling feel sluggish.

This plan is based on a read-only investigation of the Codex session
`01a0303f-b672-7b63-882e-02b815f32d85`, shown in Maxx as **Agent coding
challenge tournament**, plus the current renderer, runtime, persistence, and
artifact-loading code paths. It was cross-referenced with an independent
live-runtime investigation whose findings were incorporated here before that
source document was retired. The investigations agree on the structural causes
and priority fixes; count, frequency, and byte-accounting differences are
resolved below.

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

### Phase 5: Enforce the renderer data boundary

1. Replace renderer startup and refresh snapshots with a lightweight workspace
   catalog that excludes messages, raw runtime events, terminal archives, and
   parent context seeds.
2. Hydrate only a selected or explicitly opened thread through a thread-scoped
   snapshot API. Deduplicate concurrent requests and preserve hydrated content
   across catalog metadata refreshes.
3. Do not materialize or retain detailed child-thread event streams until that
   child transcript is opened. Continue updating the compact parent delegation
   envelope and active-turn inventory.
4. Extend the tournament gate to reject any legacy full-workspace renderer
   request, bound catalog response size, exercise lazy parent/short/child loads,
   and rerun every existing chat behavior.

This phase establishes the renderer-facing half of the storage split without
changing the durable workspace schema. The remaining Phase 3 work is still the
thread-level on-disk store, lossless migration, and storage-backed historical
paging; it must build on this API boundary rather than reintroduce workspace
snapshots.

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

The first Phase 0 baseline intentionally recorded, but did not fail on, these
then-existing deficits:

- 2,215 ms send-click-to-visible latency versus the under-100 ms target.
- 434 px sent-message top offset versus the at-most-24 px target.
- 16 px of uncommanded idle scroll drift versus the at-most-1 px target.
- Sent audio/video controls are blocked because attachment data URLs are absent
  from the current `media-src` CSP. Pending UI, persistence, image, generic-file,
  and duplicate-prevention checks pass; this separate compatibility issue is
  frozen rather than silently ignored.

That exception policy was too permissive for user-visible compatibility. It
allowed the test runner to pass even though the exact send-position behavior it
was meant to protect was broken. Phase 1 correction removed all four items from
the known-failure lists and deleted the 5,000 ms, 600 px, and 32 px allowances.
Every functional flag now fails the normal `pnpm test:chat` gate, while strict
mode additionally fails any unmet performance target. There is no green
baseline for a known chat-functionality regression.

### Phase 1 implementation status (2026-08-24)

Phase 1 is implemented against the existing persistence format. No source
transcript, fixture, archive, or live user data was removed or rewritten:

- `ThreadPresentation` is now the renderer-owned, per-thread projection. It
  retains the lossless event array, uses an event-ID `Set` for O(1) duplicate
  checks, batches new events into one revision, folds patch events once per
  batch, and reconciles unchanged timeline entities by stable key/reference.
  Snapshot reconciliation detects reordered, replaced, or otherwise changed
  event records and rebuilds the affected projection deterministically.
- Runtime events are queued by host and thread and normally flush at most once
  per animation frame, with a short timer fallback. Approval, input, error, and
  terminal events flush immediately. A 12-event store test produces one
  projection revision without replacing the workspace object.
- Selected transcripts, side chats, the side thread panel, and agent activity
  consume the keyed thread presentation. Child-only traffic preserves the
  selected parent presentation and workspace references. Delegation envelopes
  update their compact parent state directly rather than requesting a full
  workspace snapshot.
- Repeated usage events fold into one current metadata card and usage plus
  managed-agent control events are removed before row creation. They continue
  to inform projection state and agent launch timing without creating invisible
  row work or incorrect byline anchors.
- Initial and switched threads settle at the bottom after measured layout.
  Bottom-pinned streaming and resize corrections are coalesced to one scroll
  write per animation frame, while trusted wheel, pointer, and touch input
  correctly disables automatic following.
- A normal send creates a lossless, read-only optimistic user row before the
  asynchronous persistence round trip. Its text, browser annotations, and all
  attachment previews appear immediately; the canonical persisted row replaces
  it without a duplicate. The sent row is explicitly anchored to the top of the
  viewport while a short response fits below it. A shrinking trailing spacer
  preserves that position, then hands control back to ordinary bottom-follow as
  a longer streamed response fills and overflows the viewport.
- Sent image, audio, video, and file attachments are all covered by the real
  Electron journey. Attachment data URLs are permitted by `media-src`, so the
  playable audio/video controls survive optimistic-to-canonical reconciliation.
- The jitter assertion now follows the screen position of an actual visible
  transcript row. Chromium may adjust `scrollTop` to compensate for a layout
  change while keeping pixels stationary; that is no longer misclassified as
  visual jitter.
- The real Electron regression journey now injects the captured 215-event burst
  across all five child threads while observing the parent transcript. The
  verified run dispatched the burst in 1 ms, recorded zero parent transcript
  DOM mutations, and kept the parent pinned at the bottom.

Verification completed for this phase:

- Desktop TypeScript check and Electron compilation passed.
- Focused scroll, reducer, store, timeline, row, and fixture suites passed.
- The complete repository command passed 496 desktop tests, 63 mobile tests,
  and three development-instance tests.
- `pnpm test:chat:strict` passed with no known compatibility or performance
  failures. The real renderer displayed the optimistic message in 39 ms, placed
  it 0.54 px from the viewport top, kept it within 1.04 px after the short
  response, followed the overflowing response to the bottom, and recorded 0 px
  of visible idle drift. Thread switching, the scroll-to-bottom control, pinned
  and unpinned streaming, all four media forms, persistence without duplicates,
  and the parent/five-child subagent display also passed.
- The normal `pnpm test:chat` gate now applies the same mandatory functional
  assertions; none are excluded as known compatibility failures.
- `pnpm desktop:verify` passed the packaged-app smoke test.

Phase 1 now passes the strict gate for all automated behaviors listed above.

### Phase 2 implementation status (2026-08-24)

The first Phase 2 delivery is implemented without changing transcript storage,
source data, fixture data, or visible chat behavior:

- `ThreadTimeline` uses a variable-height TanStack virtualizer with stable row
  keys, measured row heights, end anchoring, eight-row overscan, and a hard
  200-row mounted ceiling. Off-window rows are evicted from React and the DOM;
  the full lossless presentation remains available to the window.
- The renderer disables browser scroll anchoring for the transcript so there is
  only one anchoring owner. Bottom-follow, unpinned reading, thread switching,
  sent-message top anchoring, and streamed growth continue to use the existing
  compatibility contract.
- Image, audio, video, and browser-artifact work is gated to a 600 px viewport
  margin and a shared maximum of three concurrent loads. Returned base64 data
  becomes scoped blob URLs rather than long-lived data URLs; every URL is
  revoked on row eviction, thread switch, or a cancelled late load. Images use
  lazy loading and asynchronous decode, while audio/video retain metadata-only
  preload.
- Initial and switched transcripts stay hidden until visible media has decoded
  and the bottom position is stable for four frames. This prevents a late image
  measurement from exposing an incorrectly positioned first frame.
- The Electron tournament journey traverses every stable row key, rejects
  duplicate mounted keys, verifies off-screen eviction and the hard ceiling,
  measures visual row drift rather than raw `scrollTop`, enforces the media
  concurrency limit, and proves object URLs fall to zero after switching away.
- Unit coverage exercises a synthetic 1,000-row virtual range, the 200-row hard
  limit, media queue cancellation, late-resource disposal, and idempotent URL
  revocation.

The verified tournament-derived run contained 99 compact presentation rows,
visited all 99, and mounted at most 32 at once. It recorded zero pixels of
visible idle and unpinned drift, a peak of two concurrent media loads, four
blob URLs across the complete traversal, and zero retained URLs after a thread
switch. Sending remained immediate at 52 ms and 0 px from the viewport top.
All compatibility and performance flags passed.

Final verification for this delivery also passed the complete repository suite
(504 desktop tests, 63 mobile tests, and three development-instance tests), the
strict tournament fixture/renderer gate, production TypeScript/Vite/Electron
builds, the release Rust runtime build, ad-hoc signing, and the packaged desktop
smoke test. Packaged verification used a separate temporary app identity so the
existing Preview and its data were not stopped or replaced.

This delivery intentionally does not claim that all of Phase 2 is complete.
Persisted image dimensions/thumbnail variants, newest-first storage paging, and
memoized row-content boundaries remain. Storage paging must be coordinated with
the Phase 3 thread-level storage boundary; the current virtual window bounds
mounted React/DOM/media work but the lossless presentation is still resident in
renderer memory.

### Phase 3 implementation status (first delivery, 2026-08-24)

The first Phase 3 delivery removes blocking persistence work and the hottest
full-workspace refreshes without changing the on-disk schema or deleting,
truncating, migrating, or rewriting existing chat data:

- Workspace cloning for persistence, normalization, compaction, JSON encoding,
  file flush/sync, and atomic rename now run on the blocking pool rather than a
  Tokio worker. JSON is streamed through a buffered writer instead of first
  allocating another complete pretty-printed `String`.
- One serialized workspace writer owns every asynchronous save. Callers receive
  monotonically increasing revisions, concurrent requests wait on one gate, and
  requests arriving in the same interaction receive one 12 ms debounce window.
  A completed write covers every revision captured in its snapshot; later
  revisions cannot be overwritten by an older writer.
- Loading a versioned document now identifies the top-level JSON shape from its
  first non-whitespace byte instead of parsing the complete workspace into an
  intermediate generic JSON value before decoding it again.
- `send_prompt` returns a small canonical admission containing the turn ID,
  newly persisted user/system messages, and thread timestamp. The renderer
  patches only that owning thread, so optimistic-to-canonical reconciliation no
  longer downloads, parses, and installs the 15+ MB workspace after a send.
- Turn completion uses a new thread-scoped reconciliation API for canonical
  messages, timestamps, session binding, and interaction requests. It does not
  transfer the raw event history or replace unrelated projects and threads.
  Queue draining waits for this reconciliation, preventing a completed-turn
  snapshot from racing and overwriting the next admitted user message.
- A deterministic Rust test launches 16 simultaneous save requests, verifies
  that they coalesce to one successful atomic write, confirms no temporary file
  remains, reloads the result, and checks representative policy, project,
  thread, and title fields for lossless preservation.
- The real Electron journey probes ordinary control requests continuously for
  one second across send persistence and canonical reconciliation. The first
  run correctly failed at 492.8 ms and exposed the renderer's post-send full
  workspace refresh. After the scoped admission/reconciliation change, the
  final captured tournament run sampled 187 requests with a 5.7 ms maximum;
  send-to-visible remained 38 ms and 0 px from the viewport top.

Verification passed the strict tournament journey with every compatibility and
performance flag enabled, all 504 desktop tests, all 63 mobile tests, the three
development-instance tests, 49 maxx-core unit tests plus its 46 persistence and
normalizer integration tests, and the 257-test Rust library run (five
environment-dependent tests ignored). Production renderer/Electron and release
Rust builds passed. The isolated, ad-hoc-signed `Maxx Phase3 Verify` packaged
smoke initially exposed a stale raw-turn-ID assumption in its harness; that
regression was corrected and the complete packaged smoke then passed.

This is not the complete Phase 3 storage migration. `workspace.json` still
contains transcript messages and raw audit events, initial startup still loads
one full workspace snapshot, and renderer memory still holds the lossless
presentations it has loaded. The remaining Phase 3 work is to introduce the
thread-level durable store, separate lightweight catalog/settings APIs from
paged thread presentation APIs, and perform the manifest-verified lossless
migration before selecting that store as authoritative.

### Phase 4 implementation status (2026-08-24)

Phase 4 adds bounded diagnostics, a non-destructive renderer recovery state
machine, and CI reliability gates without changing normal chat rendering or any
transcript data:

- Chromium User Timing now measures renderer bootstrap, selected-thread
  projection, and React commit work. The renderer coalesces the newest sample
  per metric for one second before sending a maximum 20-entry batch. Each
  thread sample carries the selected thread ID, presentation revision, total
  rows, mounted rows, and decoded-media count where applicable. The main
  process validates and bounds every value before logging it.
- Electron records renderer load duration, `unresponsive`/`responsive`
  intervals, and `render-process-gone` reason and exit code with the most recent
  thread/revision context. Successful normal rendering clears old failure
  history after 60 seconds; the monitor retains at most 32 thread contexts.
- Automatic recovery is now a finite state machine per selected thread. The
  first two failures within 60 seconds reload normally. The third opens the
  same app in safe mode; a failure of the safe-mode renderer halts automatic
  recovery and offers a native user-controlled retry or quit instead of
  entering a reload loop.
- Safe mode initially exposes only the newest 40 renderable rows and suspends
  all viewport media fetch/decode work. Its visible banner states that no chat
  data changed, can load history in 40-row pages, and provides an explicit
  **Resume full transcript** action. Safe mode never deletes, truncates,
  compacts, or rewrites a thread.
- The tournament journey now repeats the long/short/long thread-switch cycle
  three times and fails on any renderer exit, unresponsive event, safe-mode
  entry, missing performance telemetry, broken bottom anchor, or prior
  compatibility/performance regression. CI runs the strict gate for every
  desktop renderer/runtime change rather than the permissive baseline.
- A separate Electron recovery smoke deliberately kills only its isolated
  renderer four times. It asserts the exact `normal, normal, safe mode, halt`
  sequence, confirms the safe-mode transcript banner is rendered, and proves
  the fourth failure does not schedule another load. Its workspace and user
  data are temporary; live chats and the preserved fixture are never opened for
  writing.

The final tournament-derived run completed all three switch cycles, traversed
all 99 rows while mounting at most 32, recorded zero visible scroll drift, zero
renderer failures, and zero unresponsive events. It collected 14 bounded
performance entries; send-to-visible was 52 ms at a 0 px top offset and the
maximum of 186 backend probes during persistence was 6.9 ms. Every functional,
compatibility, and strict performance flag passed.

Final verification also passed 508 desktop tests, 63 mobile tests, three
development-instance tests, 49 maxx-core unit tests plus 46 persistence and
normalizer integration tests, and 257 Rust library tests (five
environment-dependent tests ignored). Production TypeScript/Vite/Electron and
release Rust builds passed. An isolated ad-hoc-signed `MaxxPhase4Verify`
package passed the full desktop smoke; that smoke exposed noisy rejection of
in-flight renderer requests during successful shutdown, which was corrected
and reverified before handoff.

### Phase 5 implementation status (2026-08-24)

Phase 5 implements the renderer-facing data boundary without changing,
migrating, truncating, or deleting the durable workspace or preserved fixture:

- `workspace_catalog` constructs lightweight thread entries field by field. It
  retains sidebar/settings metadata, interaction state, and compact delegation
  records, but never clones or serializes messages, raw runtime events,
  terminal archives, or parent context seeds.
- `thread_snapshot` returns one canonical thread only when that thread is
  selected, opened as a side thread, or opened from Subagents. Concurrent opens
  share one request. Hydrated transcript bodies and their stable presentation
  survive later catalog refreshes while newer catalog metadata remains
  authoritative.
- Live events for unopened child threads update the bounded active-turn and
  parent delegation state without constructing a child presentation or keeping
  its detailed delta stream in renderer memory. Opening the child later loads
  its canonical backend snapshot.
- Local, connected-remote, preview, and host-routed IPC surfaces share the new
  contracts. Offline remote cache fallback remains unchanged: already cached
  readable content is retained if the remote catalog request is unavailable.
- The tournament journey records every renderer runtime method and response
  size. It fails if `workspace_snapshot` is called, if the workspace catalog is
  empty or reaches 1 MB, or if thread switching and subagent inspection do not
  produce thread-scoped hydration.

The strict journey caught and drove fixes for three integration regressions
before handoff. Subagents detail initially selected a catalog-only child without
hydrating it. The first catalog entry also mounted an empty timeline before its
thread snapshot arrived, so initial bottom positioning ran too early. Finally,
managed child activity was briefly classified as anchored side-chat activity,
which needlessly invalidated the parent transcript. Child selection now
hydrates immediately, the selected timeline mounts only after hydration, and
the parent derives side-chat busy state only from actual side chats.

The child-isolation check now waits for late media decode and virtual-row
measurement to reach a quiet baseline before it sends the child burst. This
keeps the assertion strict about the work under test instead of counting
unrelated initial settling. The final run dispatched 215 child events with zero
parent transcript mutations. It used a 40,795-byte maximum catalog, made zero
full-workspace renderer calls, and performed five on-demand thread loads. All
29 functional and compatibility gates passed, including initial/switch bottom
positioning, 42 ms send-to-visible at a 0 px top offset, media, scroll
anchoring, streaming, the scroll-to-bottom button, complete virtualized
traversal, and Subagents. The renderer reported zero exits and zero
unresponsive events.

Final verification passed 511 desktop tests, 63 mobile tests, three
development-instance tests, 50 maxx-core unit tests plus 46 persistence and
normalizer integration tests, and 257 Rust library tests (five
environment-dependent tests ignored). Production TypeScript/Vite/Electron and
release Rust builds passed. The isolated, uniquely identified
`MaxxPhase5Verify` package passed strict signature verification and the full
desktop smoke, then remained running under `com.maxx.phase5.verify` for human
verification.

### Active-scroll smoothing follow-up (2026-08-24)

The long-chat virtual window is now stable while rows with different heights
are measured, decoded, or resized. This follow-up preserves the Phase 1-5 data
and presentation behavior; it does not remove, rewrite, compact, or migrate any
chat content.

- The strict tournament journey now scrolls continuously while deliberately
  increasing an already mounted row above the viewport by 160 px. Before this
  work the visible anchor moved by exactly 160 px, so the regression was
  deterministic rather than subjective. The journey fails if visual error is
  greater than 2 px.
- A resize above the fold captures the first unaffected visible row and
  restores that row's exact visual offset after the virtual layout changes.
  Bottom-follow and sent-message anchoring remain authoritative, so this
  correction cannot fight streaming, Scroll to bottom, or send/top alignment.
- Virtual row transforms and total window height are now written directly to
  the DOM. Scroll-only position changes no longer require React commits, and
  React 19 lifecycle `flushSync` is disabled. ResizeObserver measurement is
  frame-batched, eliminating the repeated observer-loop and lifecycle warnings
  seen while rapidly traversing the tournament transcript.
- Row estimates account for the transcript width, every explicit line, rich
  attachments, and large text blocks. Measured heights are retained in a
  bounded thread/width cache so revisiting a region or switching back to a
  thread does not relearn the same geometry.
- Images, video, and browser screenshots reserve a bounded aspect-ratio frame
  before loading. Their intrinsic dimensions are retained in a bounded,
  versioned hint cache for later mounts. The skeleton and decoded media occupy
  the same frame, so decode no longer introduces a large row-height change.
- Ordinary chats with at most 60 low-cost rows remain in normal document flow.
  Rich or long chats continue to use the hard-capped virtual window. This keeps
  virtualization's complexity out of transcripts that do not need it while
  preserving bounded DOM and media behavior for the tournament case.

The final strict tournament run passed every compatibility and performance
gate. It traversed all 99 fixture rows while mounting at most 31, displayed all
five subagents and browser media, and recorded 0 px active-scroll error, 0.1875
px maximum idle visual drift, zero parent mutations during the child burst,
zero renderer exits, and zero unresponsive events. Send-to-visible was 43 ms
with a 0.171875 px top offset, and the maximum backend persistence probe was
11.4 ms. The run emitted neither the prior React `flushSync` warning nor a
ResizeObserver loop warning.

Final verification passed 519 desktop tests, 63 mobile tests, three
development-instance tests, the complete Rust workspace (257 main-library
tests plus all integration, maxx-core, persistence, and normalizer suites; the
seven explicitly environment-dependent tests remained ignored), production
TypeScript/Vite/Electron builds, and the isolated packaged desktop smoke. A
real wheel-scroll pass in the development app exercised the preserved
`01a0303f-b672-7b63-882e-02b815f32d85` tournament task through mixed images,
tables, code, commands, and subagent content in both directions, then verified
Scroll to bottom. The signed `Maxx Preview` package remains available under
the isolated `com.maxx.preview` identity for human verification.

The portrait browser-screenshot regression reported in session
`01a03560-3ccf-7f92-a0da-bef2b760170d` is also covered. PNG dimensions are
read from the fixed IHDR header before the media source is painted, so a
portrait artifact reserves its real aspect ratio on its first mount instead of
using the temporary 16:10 fallback for the lifetime of that mount. General
image and video frames likewise adopt decoded metadata immediately and retain
the result for later virtualized mounts. The strict Electron journey now
asserts that a decoded browser artifact's rendered frame matches its natural
aspect ratio, in addition to asserting that it loaded. The final journey passed
that new gate, preserved 0 px active-scroll error, traversed all 99 rows while
mounting at most 32, and had no compatibility or performance failures. The
complete test run now passes 520 desktop tests, 63 mobile tests, and three
development-instance tests. Cold-load Computer Use verification against the
reported session showed its 718 by 1622 screenshot left-aligned in a narrow
portrait frame with no wide side gutters.

### Streaming scroll-wobble follow-up (2026-08-24)

The bottom-pinned streaming path now has one scroll owner. Previously the
virtualizer anchored to the end of its own row container while Maxx separately
anchored the complete transcript, which also includes the sent-message spacer.
Those endpoints differed. As streamed rows grew and were remeasured, the
virtualizer, browser anchoring, and Maxx bottom-follow could issue competing
scroll corrections in adjacent frames. The result was a small but continuous
up/down reversal even though the transcript eventually reached the bottom.

- Browser scroll anchoring remains disabled for the managed transcript.
- The virtualizer no longer follows appended rows or remaps the viewport to its
  internal end. Maxx owns initial bottom placement, sent-message top anchoring,
  bottom-follow, and preservation of an unpinned reading position.
- While the sent-message spacer is active, streaming keeps the submitted row
  at its exact viewport-top anchor. Once the response outgrows that reserved
  space, normal bottom-follow takes over.
- Resize-based virtualizer corrections are suppressed while bottom-follow or
  sent-message anchoring is authoritative, so row measurement cannot fight the
  active scroll contract.
- The strict Electron journey now samples `scrollTop` on every animation frame
  while injecting 40 paragraph-sized streaming deltas. It requires meaningful
  forward travel and fails on either a single backward movement greater than
  0.5 px or more than 1 px of cumulative backward movement. This catches
  oscillation that a final "is at bottom" assertion cannot detect.

Before the fix, the new journey reproduced a 55.5 px backward reversal. The
verified run sampled 91 frames, advanced 2,777 px, and recorded 0 px maximum
and cumulative backward movement. The sent row remained 0.046875 px from the
viewport top while the response fit, then followed the overflowing response to
the bottom. All 99 fixture rows remained traversable with at most 32 mounted,
all compatibility and performance gates passed, and the complete repository
suite passed 520 desktop tests, 63 mobile tests, and three development-instance
tests.

### Atomic thread-switch follow-up (2026-08-24)

Long virtualized chats no longer expose either their estimated layout or a
blank transcript while switching. The original readiness guard correctly hid
unstable virtualizer frames, but it immediately removed the previous chat and
left the transcript area blank while the incoming thread waited for four
stable bottom-aligned frames. The tournament fixture remained blank for seven
animation frames, compared with five for its short text-only companion, which
made the eventual reveal look like a content-height flash.

The primary timeline now retains the last stable transcript as a noninteractive,
accessibility-hidden layer while the incoming thread mounts and measures. The
incoming thread still waits for its media-settled, bottom-aligned stability
gate. Its ready signal and the removal of the retained layer occur in the same
React batch, so the user sees one atomic replacement instead of estimated,
blank, and corrected states. A quick switch back cancels the pending layer and
keeps the already stable transcript.

The strict Electron journey now samples all 90 animation frames of the
short-to-tournament switch. It fails if no stable transcript is visible in any
frame, if the incoming chat's first visible frame is not at the bottom, or if
any shared visible row moves more than 2 px after reveal. It also records
scroll-height changes and the number of visible layout-change frames.

An intentionally early reveal reproduced the reported defect with a 345.5 px
visible row shift, a 1,239 px scroll-height correction, a 346 px temporary
bottom-distance error, and four visible layout-change frames. The final atomic
switch recorded zero blank frames, 0 px shared-row movement, 0 px visible
scroll-height change, and a 0.5 px maximum bottom-distance rounding error. The
complete functional and performance journey passed, as did 520 desktop tests,
63 mobile tests, and three development-instance tests. Computer Use verification
also switched the preserved development tasks in both directions and confirmed
the correct final content and bottom position without changing transcript data.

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

## Development lifecycle reliability follow-up (2026-08-25)

The performance telemetry added in Phase 4 exposed a separate development-only
crash path. If the terminal or PTY that launched `pnpm dev` disappeared, the
detached Vite and Electron services could outlive their supervisor while still
holding the dead terminal as stdout and stderr. A later telemetry write from
the Electron main process then failed with `EIO`; because that diagnostic write
was unguarded, Electron treated it as an uncaught main-process exception.

The development lifecycle now has two independent protections:

- Main-process diagnostics use failure-tolerant writers. A synchronous `EIO`,
  an asynchronous write error, or a stream error disables only the affected
  diagnostic sink; it cannot crash the application.
- Each long-lived development service runs beneath a checkout-specific wrapper.
  The wrapper owns a parent-control pipe, captures stable service logs under
  `.maxx-dev`, and terminates its complete process group when the supervisor
  closes the pipe, exits, or is killed. Startup and `pnpm dev:stop` can reclaim
  a stale group only after verifying the recorded checkout path, wrapper path,
  service name, supervisor PID, and process-group identity.

Lifecycle tests cover disconnected terminal output, strict stale-process
identity checks, forced supervisor death, and control-pipe cleanup. Live
verification also covered graceful `SIGHUP`, `SIGKILL` of the supervisor,
automatic stale-state recovery, and explicit `pnpm dev:stop`; in every case the
Vite, Electron, and sidecar descendants exited and their ports closed. This
cleanup removes only development process state and never transcript or chat
data.
