# Chat view performance

Date: 2026-08-24
Status: findings and proposed plan; no code changed

Investigation of sustained sluggishness and repeated renderer crashes in the
chat transcript, using the live `maxx-desktop-dev-a676bcf4d73d` dev instance and
the "Agent coding challenge tournament" thread (Codex session
`01a0303f-b672-7b63`). The thread is the worst case the product currently
produces: a primary agent driving five delegated subagents, with browser
screenshots interleaved into the transcript.

## Measurements

| | |
|---|---|
| Renderer RSS, idle | 730 MB |
| Main process / Rust sidecar RSS | 245 MB / 309 MB |
| `workspace.json` | 24.1 MB, 7 threads, ~24,600 runtime events |
| Tournament thread | 4,017 events across **2 turns**, 2.39 MB |
| Tournament thread, rendered | 362 timeline items, 369 rows, 925 DOM elements |
| Subagent threads | 5,000 events each — pinned at the retention cap |
| `buildTimeline` over 4k events | 2–3 ms |
| Streaming simulation (reduce + rebuild, per event) | 1.0 ms |
| Full timeline server render | 106 ms |
| Workspace `JSON.parse` / `structuredClone` | 26 ms / 41 ms, ~22 MB heap per copy |

Two facts frame everything below.

**79% of the thread's events are text deltas.** 3,191 of 4,017 events are
`assistant.text.delta`, and they fold into 17 assistant text blocks totalling
14 KB. They are persisted permanently and re-folded from scratch on every
render.

**Another 194 events paint nothing.** `ActivityCard` returns `null` for
`usage` events, but `buildRows` still creates a row, a key, and a React element
for each one.

`~/Library/Logs/DiagnosticReports` holds three Electron crashes from 2026-08-23,
but all three are `NSApplication init` launch crashes and unrelated to the chat
view. The chat-view crash leaves no crash report: `main.ts` catches
`render-process-gone` and silently reloads the renderer, so a renderer OOM
presents to the user as "the thread crashed" with no evidence anywhere.

## Root causes

### 1. The monolithic workspace document is the store root

Every runtime event runs `reduceRuntimeEvent`, which rebuilds
`workspace → projects[] → threads[] → runtimeEvents[]` and replaces the store's
`workspace` identity. Thirteen components subscribe to `state.workspace`
(`Sidebar`, `SidePanel`, `SearchPalette`, `SettingsPanel`, `AgentsView`,
`AutomationsView`, `ThreadView`, and others), so a single streaming token
re-renders the entire application.

Inside the reducer, `store/threadActivity.ts:155`:

```ts
if (thread.runtimeEvents.some((e) => e.id === envelope.event.id)) return thread;
runtimeEvents: [...thread.runtimeEvents, envelope.event],
```

A linear dedupe scan plus a full array copy, per event, is O(n²) over a turn.

`ThreadView.tsx:233` then memoizes on `[thread]`, whose identity just changed,
so `buildTimeline` re-folds all 4,017 events — including a full `orderedEvents`
sort — and `buildRows` re-sorts 369 rows, on every event.

### 2. `refresh()` re-pulls the entire 24 MB workspace, driven by subagent churn

`appStore.ts:483` wires `delegation://updated` straight to a full refresh, and
`applyTurnFinished` ends with one as well:

```ts
await ipc.onDelegationUpdated(() => { void get().refresh(); });
```

Each `refresh()` is: Rust `workspace.lock().clone()` → `serde_json` → a single
~24 MB newline-delimited JSON line through the sidecar's `readline` →
`JSON.parse` in the main process → `structuredClone` across `contextBridge` →
a brand-new 22 MB object graph → every memo in the application invalidated →
full re-render, and 22 MB of immediate garbage.

In a subagent tournament, `delegation://updated` fires on every state transition
of every agent. This is the most likely crash vector.

### 3. The Rust save path is a synchronous full-document rewrite

`state.rs:206` calls into `persist.rs:687`, which clones the 24 MB document,
runs `normalize()`, runs `compact()` over every thread (re-sorting all 24,600
events), serializes with `serde_json::to_string_pretty`, writes a temp file, and
renames. There is no `spawn_blocking`, and there are five call sites in
`agent_service/mod.rs` plus one per turn finish. It stalls the tokio runtime, so
event delivery pauses and then arrives as a burst the renderer must absorb all
at once.

### 4. No virtualization and no memoized rows

`ThreadView.tsx:884` is a bare `rows.map(...)`. Every row rebuilds on every
event, and nothing bounds transcript length. 369 rows is survivable; nothing in
the design prevents 5,000.

### 5. Images cross IPC as base64 and become `data:` URLs

`browserUiArtifact` returns base64 and `browserArtifactDataURL` builds a `data:`
URL held in React state (`EventCards.tsx:130`). The string sits in the JS heap
*and* Chromium decodes it into a bitmap it cannot evict. Local files already go
through the `maxx-media://` protocol registered at `main.ts:187`; browser
artifacts and remote media do not. The Codex rollout for this session is 8.5 MB,
of which 3.1 MB is base64 screenshots across 10 blobs, the largest 640 KB.

### 6. The Agents panel doubles per-event cost, exactly in the subagent case

`AgentActivityView` calls `buildAgentRuns(events)`, which calls
`orderedEvents(events)` — a second full sort of all 4,017 events, memoized on
`events`, which changes on every event.

### 7. Unmemoized linear scans on the render path

`ThreadSummary.tsx:17-18` runs two `.filter()` passes over `runtimeEvents` per
render. `SidePanel.tsx:136` calls `hasSubagentActivity` unmemoized.
`ThreadView.tsx:460` runs a `flatMap` over all events.

### 8. ResizeObserver writes `scrollTop` on every content resize

`ThreadView.tsx:857` forces a synchronous layout on each event while the
viewport is pinned to the bottom.

### Related correctness bug

`bylineAnchors` selects the first row for which `rendersRow` returns true, but
`usage` rows pass `rendersRow` and then render `null`. `ThreadView.tsx:1013`
does `if (!byline || rendered === null) return rendered;`, so when a `usage`
event opens a turn, that agent's byline is dropped for the whole turn. This is
the exact failure the function's own doc comment warns about, and folding
non-painting kinds out of `buildRows` fixes it alongside the performance work.

## Plan

Ordered by leverage. A through D remove the structural costs; E and F are what
keep the view fast as threads grow without bound.

### A. Move runtime events out of the workspace tree

Normalize to `eventsByThread: Record<threadID, ThreadEventLog>` at the store
root, leaving the workspace document to hold metadata only. Keep a per-thread
`Set<eventID>` for O(1) dedupe. Selectors become thread-scoped, so the sidebar,
settings, and search stop re-rendering on token deltas. This is the single
highest-leverage change.

### B. Make `buildTimeline` incremental

Cache `(lastEventCount, items)` per thread and append only new events. Live
events arrive append-only and pre-sorted within a turn, so the `orderedEvents`
full sort is only needed on a cold load from disk, never on the streaming path.

### C. Coalesce deltas at the source, in Rust

Fold `assistant.text.delta` and `reasoning.summary` chunks into the preceding
event of the same turn and item *before persisting*, while continuing to stream
deltas to the UI. This removes 79% of events and roughly 45% of bytes, and makes
cold-load rebuild nearly free. Apply the same treatment to `usage` — retain only
the latest per turn — and stop emitting rows for kinds that never paint, which
also resolves the byline bug above.

### D. Delete full-workspace refreshes

`delegation://updated` already carries the delegation in its envelope; apply it
with a targeted reducer instead of refetching. For `turn://finished`, have the
backend include the reconciled thread in the payload, or add a
`thread_snapshot(threadID)` call. Longer term, split the sidecar API into
`workspace_snapshot` (metadata only) and `thread_events(threadID,
afterSequence)`, so nothing ever ships 24 MB across two process boundaries.

### E. Virtualize the transcript

Extract a `React.memo`'d row component keyed on `row.key`, then either apply
`content-visibility: auto` with `contain-intrinsic-size` per row — no new
dependency, handles variable heights, keeps find-in-page working — or adopt a
windowing library for a hard bound. This is what makes the view never bog down
regardless of length.

### F. Serve images over a protocol instead of IPC

Extend the `maxx-media://` handler to cover browser artifacts and remote media,
e.g. `maxx-artifact://{threadID}/{artifactID}`. The `<img src>` points at it,
Chromium owns decode and eviction, and IPC carries a URL instead of 400 KB of
base64. Add `loading="lazy"` and intrinsic dimensions.

### G. Fix the save path

Use `serde_json::to_writer` into a `BufWriter` rather than `to_string_pretty`,
run it under `spawn_blocking`, and debounce to roughly 500 ms while always
flushing on turn terminal and on shutdown. The durable fix is an append-only
per-thread JSONL event log plus a small workspace index: a save becomes an
append rather than a 24 MB rewrite, and lazy per-thread loading falls out of the
same change.

### H. Local cleanups

- Batch `applyRuntimeEvent` through a rAF-coalesced queue so a 50-delta burst
  becomes one store commit.
- rAF-coalesce the ResizeObserver `scrollTop` write.
- Share one timeline result between `ThreadView` and `AgentActivityView`.
- Memoize the `ThreadSummary` and `SidePanel` scans.
- Render only the first few KB of a collapsed `<pre>`, expanding on demand.

### I. Make future crashes visible

`render-process-gone` currently reloads silently. Log the reason (`oom` versus
`crashed`) to disk. Without it there is no evidence of what killed the renderer,
which is why previous fixes could not be confirmed.

## Expected outcome

A through D should take the per-event cost from ~1 ms plus a whole-application
re-render down to near zero, and eliminate the 24 MB round trips that are the
most likely cause of the crashes. E and F bound the cost of a long transcript so
that thread length stops being a variable at all.
