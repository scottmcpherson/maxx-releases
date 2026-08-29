# Electron desktop performance

## Reproducible packaged benchmark

Run the benchmark from the repository root:

```sh
pnpm benchmark:desktop --enforce --output=performance-results/local.json
```

The command builds and ad-hoc signs the checkout's labeled, isolated arm64
Preview, then performs 10 cold launches, one excluded warm-up launch, 20 warm
launches, and five idle samples after a fixed stabilization period. Cold runs
use a fresh isolated user-data directory. Warm runs reuse only the benchmark's
isolated user-data directory. macOS file caches are not purged.

The JSON report contains source and system identity, toolchain versions, raw
startup milestones, the complete process tree, physical footprint, RSS, CPU,
process count, an app/ASAR file inventory, directory totals, production
dependencies, initial renderer scripts, and median/p90/min/max summaries.
Application physical footprint is the sum of per-process `footprint` values,
matching the original reference measurement. One multi-process invocation is
also retained in raw diagnostics to expose shared GPU/IOSurface accounting.
Production Maxx, its bundle identifier, data, Keychain namespace, ports, and
updater state are not used.

Useful options:

- `--skip-build` benchmarks the already packaged Preview.
- `--cold-runs=N`, `--warm-runs=N`, and `--idle-samples=N` shorten an
  investigative run; do not use them for an accepted baseline.
- `--baseline=none` records a candidate without comparing it to the checked-in
  baseline.
- `--enforce` fails hard size/startup/CPU/file-content budgets, unexpected
  production dependencies, or a regression over 10% from the accepted
  baseline. Regressions over 5% are reported as warnings.

## Milestone definitions

Benchmark startup begins immediately before the parent spawns the packaged
binary; the child converts that fixed launch origin into monotonic
process-relative timestamps. `firstFrame` is recorded after two renderer
animation frames. `shellInteractive` is recorded only after
the initial workspace catalog, active-turn reconciliation, and required thread
hydration complete. The benchmark therefore distinguishes a painted window
from a shell ready for normal input.

The diagnostic log emits `MAXX_STARTUP_MILESTONES`. Benchmark mode writes the
same milestones atomically into each raw launch record. These diagnostics are
not exposed in the product UI.

## Budgets

The checked-in hard budgets are:

| Metric | Budget |
| --- | ---: |
| Installed application | 375 MiB |
| Compressed ZIP | 120 MiB |
| Application payload | 30 MiB |
| Initial renderer JavaScript | 1.5 MiB gzip |
| Cold first frame | 500 ms |
| Cold usable shell | 750 ms |
| Warm usable shell | 400 ms |
| Renderer startup long task | no task over 50 ms |
| Sustained idle CPU median | less than 1% |
| Source maps, tests, docs, examples, or demos | zero |

Physical footprint (160 MiB) and summed RSS (350 MiB) are recorded and compared
to the accepted baseline but are not CI hard failures because macOS accounting
and CI host architecture materially affect them. They remain product decision
targets and must be reported honestly in release reviews.

The release workflow runs this gate and uploads the complete JSON as a build
artifact. `apps/desktop/performance-baseline.json` is the accepted comparison
point, including the exact expected production dependency set.
Numeric baseline regressions are compared only on the same architecture;
hard budgets and the expected dependency set apply on every architecture.

## Streaming and navigation soak

Run the long-conversation soak with:

```sh
pnpm test:chat:soak
```

It executes the normal compatibility and performance journey against the
isolated 1,000-message fixture, then spends 30 minutes repeatedly navigating
between short and long threads every five seconds while injecting a 20-delta
streaming burst every other navigation cycle. Sampling begins after a one-minute
steady-state stabilization window, following the functional setup journey. The
full-duration retained-growth verdict compares the median of the first five
steady-state samples with the median of the final five samples. Navigation runs from one
long-lived renderer automation program so repeated script compilation does not
contaminate renderer-memory results. It
samples the complete Electron and Rust process tree once per minute and writes
raw physical-footprint, RSS, CPU, and per-process data to
`apps/desktop/performance-results/chat-soak.json`. The command fails if it
collects no samples, physical footprint rises at every sample, or retained
physical growth exceeds 10 MiB.
