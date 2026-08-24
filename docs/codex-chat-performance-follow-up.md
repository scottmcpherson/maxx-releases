# Codex Chat Performance Follow-up: Phase 6

Related completed plan: [Codex chat performance](./codex-chat-performance.md).

## Purpose

Phase 6 completes the durable half of the chat performance architecture. The
renderer already has a thread-scoped data boundary, bounded transcript
rendering, image lifecycle controls, streaming scroll ownership, task-switch
stability, telemetry, and regression coverage. The remaining large structural
cost is that durable transcript data is still coupled to the monolithic
workspace representation and historical rows are not retrieved from storage as
bounded pages.

This phase will move transcript content into thread-level durable storage and
load only the history required for the current viewport. It must improve load
time, persistence cost, renderer memory, and crash resistance without changing
the user's perceived chat behavior or deleting any data.

## Completed foundation and measured baseline

Phases 0-5 and their scroll/media follow-ups were completed and verified on
2026-08-24. The independent Claude investigation document has been retired;
this section preserves the information required to understand and verify Phase
6 alongside the completed Codex plan.

### Preserved performance corpus

- The source task is **Agent coding challenge tournament**, provider session
  `01a0303f-b672-7b63-882e-02b815f32d85`.
- Its parent and five delegated child threads contain 28,581 captured runtime
  events. The parent contains 4,017 events, including 3,191 assistant text
  deltas, and the family contains 26 messages and five delegations.
- The inspected compact workspace was approximately 15.2 MB; its pretty JSON
  representation was approximately 24.1 MB.
- The checksum-preserved private archive is
  `/Users/scott/Documents/Maxx Test Archives/01a0303f-b672-7b63-882e-02b815f32d85`.
- The redacted deterministic fixture is
  `apps/desktop/src/test/fixtures/chat-tournament`. It preserves event shape,
  ordering, relationships, artifact identity, and media dimensions without
  exposing the private transcript.
- Tests always copy the fixture into temporary user data. They never resume the
  provider session or write to the archive, fixture source, or live Maxx data.

### Original bottlenecks

The initial renderer rebuilt and sorted the selected timeline for high-rate
runtime patches, child activity invalidated the parent workspace object,
delegation updates could transfer the complete workspace, and persistence
cloned and rewrote the monolithic document. The long parent mounted 369 rows
and 925 DOM elements, historical media loaded eagerly, and a full timeline
server render measured 106 ms. The isolated reduce-and-rebuild path consumed
approximately 1 ms per event while the captured workload peaked at 215 events
per second. Initial renderer RSS was measured at 730 MB, but that number
included general application overhead and is not a clean before/after memory
benchmark.

### Completed Phase 0-5 behavior

- A real Electron regression journey protects the preserved tournament
  semantics, media, subagents, task switching, send behavior, scrolling,
  streaming, persistence, recovery, and resource ceilings.
- Per-thread presentation projections batch events, deduplicate by stable ID,
  reconcile by stable key, and prevent child-only traffic from rerendering the
  selected parent transcript.
- Optimistic messages display before persistence and reconcile to canonical
  messages without duplication. Sent-message top anchoring, bottom-follow, and
  unpinned reading positions have one explicit scroll owner.
- Long and rich transcripts use a variable-height virtualizer with stable keys,
  measured height caching, overscan, and a hard 200-row mounted ceiling. Short,
  inexpensive transcripts remain in normal document flow.
- Media work is viewport-gated to a 600 px margin, limited to three concurrent
  loads, delivered through revocable blob URLs, and released after eviction or
  task switching. Images reserve their known aspect ratio before paint.
- Persistence serialization and file I/O run off the async runtime through one
  serialized, coalescing writer. Send admission and turn reconciliation are
  thread-scoped instead of returning the complete workspace.
- Renderer startup and refresh use a lightweight workspace catalog. Only the
  selected or explicitly opened thread is hydrated; unopened child transcripts
  remain backend-owned. The backend still loads the complete monolithic
  `workspace.json`, and each opened thread still hydrates its complete snapshot.
- Bounded performance telemetry, renderer failure reporting, repeated-crash
  safe mode, and packaged recovery verification are in place.

### Verified improvements

| Area | Before | Verified result |
| --- | ---: | ---: |
| Send click to visible | 2,215 ms | 39-52 ms; latest 43 ms |
| Sent-message top offset | 434 px | Approximately 0 px |
| Catalog/metadata response | Approximately 15.2 MB full workspace | Maximum 40,795 bytes |
| Backend control responsiveness during persistence | 492.8 ms maximum | 5.7-11.4 ms maximum |
| Mounted transcript rows | 369-row baseline | 31-32 maximum in the tournament journey |
| Parent mutations during 215 child events | Parent invalidated by child traffic | 0 parent transcript DOM mutations |
| Active-scroll resize error | 160 px | 0 px |
| Streaming backward reversal | 55.5 px | 0 px across 91 sampled frames |
| Task-switch blank interval | 7 animation frames | 0 frames |
| Task-switch shared-row movement | 345.5 px | 0 px |
| Visible switch height correction | 1,239 px | 0 px |
| Media concurrency | Eager mounted-history loading | Limit 3; observed peak 2 |
| Media cleanup after switch | Unbounded mounted lifetime | 0 retained object URLs |

The latest strict journey traversed all 99 compact fixture rows while mounting
at most 32, advanced a 40-delta stream by 2,777 px with no backward movement,
showed no switch blank frame or shared-row motion, displayed every subagent and
media form, and recorded no renderer exit or unresponsive event. The complete
verification passed 520 desktop tests, 63 mobile tests, three development-
instance tests, production builds, and packaged desktop smoke.

### Existing regression commands

Run the complete gate with `pnpm test:chat`. Focused commands are:

```sh
pnpm test:chat:fixture
pnpm test:chat:journey
pnpm test:chat:compatibility
pnpm test:chat:performance
pnpm test:chat:strict
```

Phase 6 must preserve every completed behavior and measured resource bound
above. It specifically addresses the remaining full-backend-workspace,
full-selected-thread hydration, renderer page-cache, and durable paging costs.

## Primary outcome

After Phase 6:

- Opening a task transfers only its newest transcript page and lightweight task
  metadata.
- Scrolling upward retrieves older pages asynchronously while preserving the
  exact visual anchor.
- The renderer keeps a hard-bounded page cache and mounted-row window, so memory
  does not grow with total transcript length.
- Streaming and persistence touch only the active thread rather than rebuilding
  or serializing the complete workspace.
- Whole-transcript features use storage-backed queries and do not depend on
  which pages happen to be mounted.
- The preserved tournament transcript remains lossless and behaves identically
  from the user's perspective.

## Non-negotiable source-of-truth invariant

Storage-backed paging must not introduce an additional source of truth.

> For any thread and revision, exactly one durable store is authoritative.
> Every renderer page, cache entry, presentation row, and mounted DOM node is a
> disposable view of that authoritative revision.

The ownership boundaries are:

| Data | Authority |
| --- | --- |
| Project, task catalog, settings, and lightweight status | Workspace/catalog store |
| Messages, ordering, tool and command events, subagent records, media references, and terminal state | Thread transcript store |
| Presentation rows and paging indexes | Rebuildable projections derived from canonical thread records |
| Loaded pages and virtualizer measurements | Disposable renderer cache |
| Visible rows | Disposable DOM projection |
| Preserved tournament corpus and provider logs | Read-only audit and recovery inputs, not normal writable application state |

There must be no long-running dual-write mode. During conversion, the existing
store remains authoritative while a candidate thread store is built and
verified. A single atomic cutover changes the authority. After cutover, the
application stops reading and writing the obsolete transcript representation.
The preserved source is retained for recovery and verification until explicit
future authorization allows its removal.

## Recommended storage architecture

Use the repository's existing bundled `rusqlite` dependency for a thread-level
SQLite store. SQLite provides indexed cursor queries, transactions, atomic
commits, crash recovery, and bounded reads without adding a new storage stack.

The durable model should contain:

- Stable thread IDs and stable record or event IDs.
- Immutable ordering keys that remain deterministic when timestamps collide.
- Canonical message and runtime/audit records.
- Artifact references and media metadata, including known dimensions.
- Thread revision and terminal-state metadata.
- Rebuildable presentation records or indexes required for efficient paging.

The exact schema should stay minimal. Presentation data may be materialized for
speed, but it is derived data and must be reproducible from canonical records.
SQLite journals, backups, and conversion copies are durability mechanisms, not
independent authorities.

All writes must pass through one serialized writer. Related canonical records,
projection updates, thread revision changes, and terminal-state changes must
commit atomically. Renderer reads must never block the UI thread.

## Paging contract

The renderer-facing contract should expose thread-scoped operations rather than
database details:

- Open the newest page for a thread at a known revision.
- Read older rows before an exclusive stable cursor.
- Optionally read newer rows after a cursor for recovery or rehydration.
- Return page bounds, revision, `hasOlder`, and `hasNewer` with each result.
- Reject or clearly supersede results for a stale thread or revision.
- Deduplicate overlapping live and historical records by stable row ID.

The initial target is 100-200 presentation rows per page, tuned with the real
tournament corpus rather than treated as a permanent magic number. Page
queries must use deterministic exclusive cursors; offset-based paging is not
acceptable because concurrent appends can create gaps and duplicates.

## Renderer page cache

Storage paging only produces a resource bound if the renderer also evicts old
pages. Loading pages indefinitely would recreate the current memory problem.

The renderer must therefore:

- Keep the active page and a small number of neighboring pages.
- Prefetch an older page before the viewport reaches the current top boundary.
- Enforce a hard row/page cache ceiling.
- Evict distant pages without deleting durable transcript data.
- Cancel or discard requests from a previously selected thread or revision.
- Rehydrate an evicted page deterministically when the user scrolls back.
- Preserve ephemeral UI state deliberately where required rather than treating
  mounted React state as durable data.

The existing virtualizer remains responsible for the mounted-row ceiling. The
page cache controls how much transcript data is retained in the renderer; the
virtualizer controls how much of that retained data is mounted in the DOM.

## Scroll and interaction invariants

The user-visible behavior must remain identical:

1. A sent message displays immediately and moves to the top of the visible
   transcript area while the response begins below it.
2. Switching tasks initially shows the bottom of the selected transcript with
   no blank or unstable intermediate frame.
3. When the user is following the bottom, streamed content continues to remain
   visible without wobble or backward movement.
4. When the user has scrolled away from the bottom, streaming does not steal
   their position.
5. Loading or evicting historical pages does not create a visible jump.
6. The scroll-to-bottom button reaches the actual newest content and resumes
   bottom-follow behavior.
7. Images, attachments, commands, tools, approvals, and all other media retain
   their existing behavior.
8. Parent and child subagent activity remains complete, ordered, and available.

When an older page is prepended, capture both the stable anchor row ID and its
pixel offset from the viewport before changing the loaded window. Restore that
same row and pixel offset after insertion and measurement. Late image or rich
row measurements must feed the existing height cache without producing a
visible correction during active scrolling.

## Whole-transcript operations

Features that conceptually operate on the complete transcript must not silently
operate only on loaded pages. Search, copy-all, export, audit, artifact lookup,
subagent summaries, and recovery should use explicit storage-backed operations
or clearly scoped UI behavior.

This is a correctness boundary: the renderer's page cache is never evidence
that the complete transcript has been loaded.

## Delivery plan

### 6.0 Freeze contracts and baselines

1. Record the current authoritative-storage and renderer-loading paths.
2. Freeze the semantic manifest for the preserved tournament corpus: counts,
   stable IDs, ordering, content hashes, relationships, artifacts, and terminal
   state.
3. Record current initial-load bytes, load latency, persistence latency, peak
   renderer memory, steady-state memory, page/row counts, and frame stability.
4. Extend the test harness so page-boundary and eviction failures are reported
   separately from virtualization failures.

Exit gate: existing functional and performance journeys pass unchanged, and
the baseline can be reproduced from temporary copies without touching live
chat data.

### 6.1 Add the canonical thread store and serialized writer

1. Add the minimal SQLite schema and indexes.
2. Implement one serialized, transactional writer per store.
3. Persist canonical records, projection/index changes, thread revision, and
   terminal state atomically.
4. Keep catalog metadata small and remove transcript payloads from its future
   write contract.
5. Add reopen, interrupted-write, corruption-detection, and recovery tests.

Exit gate: a temporary thread store survives restart and forced interruption
with exact canonical and terminal state, but no production authority has moved.

### 6.2 Build and verify the one-time conversion

1. Convert only temporary copies of existing data first.
2. Verify record counts, stable IDs, order, text and structured-content hashes,
   parent/child relationships, artifact references, and terminal state.
3. Verify that projections rebuilt from canonical records match the current
   visible transcript semantics.
4. Make conversion restartable without duplicating records.
5. Keep the existing store authoritative until every verification gate passes.
6. Use one atomic authority marker or file replacement for final cutover; never
   select a partially built store.

Exit gate: the complete preserved tournament family converts losslessly and
repeated conversion produces the same verified result.

### 6.3 Add storage-backed page APIs

1. Implement newest-page and exclusive-cursor older-page reads.
2. Return stable bounds, revision, and availability flags.
3. Snapshot page reads consistently with concurrent appends.
4. Add deterministic overlap deduplication between loaded history and live
   projection updates.
5. Add cancellation and stale-result rejection for rapid task switching.
6. Measure query and serialization latency on the preserved corpus.

Exit gate: randomized forward/backward traversal reconstructs every transcript
row exactly once and in order while simulated live events are appended.

### 6.4 Switch initial loading to the newest page

1. Hydrate only the newest storage page when a thread opens.
2. Preserve atomic task-switch presentation so the previous stable transcript
   remains visible until the incoming newest page is measured and ready.
3. Preserve immediate sent-message placement and live-stream merging.
4. Reject any renderer request that retrieves the complete historical
   transcript during normal opening or refresh.

Exit gate: short, long, image-heavy, and subagent-heavy tasks pass the existing
task-switch, send, streaming, media, and bottom-position gates with bounded
initial payload size.

### 6.5 Add upward paging and exact anchor preservation

1. Prefetch before the visible top boundary.
2. Capture the stable anchor row and pixel offset.
3. Prepend the page, allow measurement to settle, and restore the exact anchor.
4. Exercise variable-height text, code, tools, commands, images, and subagent
   rows at page boundaries.
5. Prevent duplicate requests while a page is in flight.

Exit gate: frame-level tests report no backward scroll reversal, no visible
anchor displacement, no blank frame, and no duplicate or missing row across
every tested boundary.

### 6.6 Enforce bounded eviction and rehydration

1. Set a measured hard page/row cache ceiling.
2. Evict the farthest safe pages after loading new ones.
3. Rehydrate evicted pages when traversing back without changing scroll
   position or transcript semantics.
4. Release associated media URLs, decoded surfaces, and row measurements when
   their lifecycle permits.
5. Verify that transient task switches and canceled reads do not leak cached
   pages.

Exit gate: repeated end-to-end traversal of the tournament transcript reaches a
stable renderer-memory plateau and memory falls after the task is closed.

### 6.7 Move whole-transcript features behind storage APIs

1. Inventory search, copy, export, artifact lookup, recovery, and subagent
   summary consumers.
2. Replace assumptions that all rows exist in renderer memory.
3. Add complete-transcript result-count and content-equivalence tests.
4. Confirm that mounted rows and loaded pages do not affect results.

Exit gate: each whole-transcript operation produces identical results with one
page loaded, several pages loaded, and after eviction/rehydration.

### 6.8 Cut over and remove the obsolete path

1. Run conversion and all gates against preserved temporary copies.
2. Atomically select the verified thread store as the sole authority.
3. Remove obsolete transcript reads, writes, and full-workspace snapshot paths;
   do not retain a compatibility layer or dual writes.
4. Keep the preserved pre-cutover source unchanged for recovery until its
   retention policy is separately decided and explicitly authorized.
5. Run full tests, build, packaged smoke, live Electron verification, and crash
   recovery verification.

Exit gate: exactly one writable authority remains and no normal renderer or
persistence path depends on the obsolete transcript representation.

## Risk register and required mitigations

| Risk | Severity | Required mitigation |
| --- | --- | --- |
| Missing or corrupted records during conversion | Critical | Immutable source, complete manifest verification, atomic authority cutover |
| Gaps or duplicates at page boundaries | Critical | Stable IDs, immutable ordering tuple, exclusive cursors, overlap deduplication |
| Historical/live race | Critical | Revisioned snapshot reads and one deduplicating projection path |
| Scroll jumps during prepend or measurement | High | Stable row plus pixel-offset anchoring and frame-level regression tests |
| Regression in send, follow-bottom, or task switching | High | Existing Electron behavior suite on every implementation slice |
| Stale page appearing after task switch | High | Request scoping, cancellation, and thread/revision rejection |
| Unbounded page cache recreating memory growth | High | Hard cache ceiling and long-traversal memory plateau gate |
| Whole-transcript feature sees only loaded pages | High | Explicit storage-backed search/export/audit APIs |
| Slow disk query or IPC blocks scrolling | Medium | Indexed cursor reads, asynchronous I/O, prefetch, bounded payloads |
| Rehydration loses ephemeral interaction state | Medium | Define durable versus ephemeral state and test required preservation |
| Conversion causes long startup stall | Medium | Off-renderer conversion, measurable progress, restartability, atomic selection |
| Database projection becomes a competing truth | Critical | Canonical-record authority and deterministic rebuild tests |

## Automated verification matrix

The tracked tournament-derived fixture remains the primary gate. Tests must run
only against temporary copies and must never write to the preserved fixture or
live development data.

### Semantic preservation

- Exact canonical counts and stable IDs.
- Exact row ordering and interleaving.
- Exact final assistant, user, tool, command, approval, failure, and subagent
  content.
- Exact parent/child relationships and terminal state.
- Exact artifact references and media metadata.
- No mutation from open, page, evict, rehydrate, close, or crash recovery.

### Paging correctness

- First page, middle page, final older page, and empty-boundary behavior.
- Concurrent append while reading older pages.
- Page retry and cancellation.
- Rapid task switching with in-flight reads.
- Repeated eviction and rehydration.
- Randomized page sizes and traversal sequences reconstruct the same transcript.

### Existing perceived-functionality gates

- Sent message appears immediately and pins correctly.
- Task switch lands at the bottom without a flash.
- Text, images, attachments, audio, and all supported media continue to work.
- Long transcript scrolling has no jitter.
- Bottom-follow remains stable during streaming.
- Scroll-to-bottom works from any historical page.
- Subagents remain complete and correctly displayed.
- Search, copy, and export cover unloaded history.

### Performance and reliability gates

- Initial open transfers only catalog metadata plus the newest page.
- Page query, IPC, projection, React commit, layout, and image-decode timings are
  bounded and reported separately.
- Mounted rows remain within the virtualizer ceiling.
- Loaded pages remain within the renderer cache ceiling.
- Renderer memory plateaus during prolonged traversal and streaming.
- Memory falls after task/media closure.
- Interrupted writes and forced renderer termination do not corrupt or select a
  partial store.
- Packaged recovery enters safe mode after repeated renderer failure as it does
  today.

## Rollout and stop conditions

Phase 6 should land in working vertical slices. Do not continue to the next
slice when the current slice fails semantic equivalence, scroll stability, or
resource-bound gates.

Stop the rollout and keep the existing store authoritative if any of the
following occurs:

- A record, relationship, artifact, or terminal state cannot be verified.
- A page traversal produces a gap, duplicate, or nondeterministic order.
- A sent message, stream, task switch, or bottom-follow interaction changes
  perceptibly.
- Renderer memory continues growing after the configured cache ceiling.
- Recovery requires choosing between two writable authorities.

No live transcript data may be removed as part of this phase. Any later cleanup
of preserved pre-cutover data requires a separate retention decision and
explicit authorization.

## Definition of done

Phase 6 is complete only when:

1. Thread transcript storage is the sole durable authority for chat content.
2. Workspace/catalog persistence contains no full transcript payload.
3. Normal task opening loads only the newest bounded page.
4. Older pages load and evict with exact scroll-anchor preservation.
5. Live events and historical pages merge without gaps or duplicates.
6. Whole-transcript operations remain complete when history is unloaded.
7. The preserved tournament corpus passes exact semantic verification before
   and after conversion.
8. All existing perceived-functionality gates pass in Electron.
9. Renderer and DOM resources remain bounded and memory reaches a measured
   plateau.
10. Crash recovery cannot select a partial store or create two writable sources
    of truth.
11. Obsolete transcript persistence and full-snapshot paths are removed.
12. Full tests, build, packaged smoke, and live development verification pass,
    with the development app left running for human inspection.

## Out of scope for Phase 6

- Deleting or truncating historical chat data.
- Changing transcript presentation or chat interaction design.
- Replacing the existing virtualizer solely because paging is added.
- Making CSS containment or memoization the resource bound.
- Long-term dual writes or a permanent legacy compatibility path.
- Loading full-resolution historical media merely because its row was paged.
- Treating telemetry alone as proof of correctness.
