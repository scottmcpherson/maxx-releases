# Tournament chat regression fixture

This fixture is derived from provider session `01a0303f-b672-7b63-882e-02b815f32d85`, the long-running **Agent coding challenge tournament** task that exposed chat-view crashes and long interaction delays.

It intentionally retains the production workload's six-thread parent/subagent graph, 26 messages, 28,581 runtime events, five delegations, 15.2 MB decoded workspace document, and twelve 1218×1396 browser artifacts. Transcript letters and digits are shape-preserving masked, absolute paths are replaced, and images are heavily pixelated while keeping their decoded dimensions. The fixture is safe to commit but should still be treated as test data rather than product copy.

The unredacted source archive is stored outside the repository at:

`/Users/scott/Documents/Maxx Test Archives/01a0303f-b672-7b63-882e-02b815f32d85`

Its manifest contains SHA-256 hashes for the copied provider rollout, extracted workspace family, and original images. The live Maxx workspace and Codex rollout remain in place and are never modified by capture or test commands.

Regenerate only when intentionally replacing the golden corpus. The capture script refuses to overwrite an existing fixture or archive:

```sh
node apps/desktop/script/capture_chat_regression_fixture.mjs \
  --workspace "/path/to/workspace.json" \
  --rollout "/path/to/provider-rollout.jsonl" \
  --artifact-root "/path/to/browser-runtime/artifacts" \
  --fixture-output apps/desktop/src/test/fixtures/chat-tournament
```
