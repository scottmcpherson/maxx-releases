import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processAlive, validateSupervisorProcess, ownsDevelopmentState, reclaimStaleServices } from "./dev_process.mjs";
import { createSafeOutput } from "./safe_output.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const statePath = path.join(root, ".maxx-dev", "state.json");
const output = createSafeOutput(process.stdout);

let state = null;
try {
  state = JSON.parse(readFileSync(statePath, "utf8"));
} catch {
  output.write("[dev] This checkout is already stopped\n");
  process.exit(0);
}

const supervisor = validateSupervisorProcess({ root, state });
if (supervisor.state === "managed") {
  process.kill(state.supervisorPid, "SIGTERM");
  const deadline = Date.now() + 5_000;
  while (processAlive(state.supervisorPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const remaining = validateSupervisorProcess({ root, state });
  if (remaining.state === "managed") {
    throw new Error(`Development supervisor ${state.supervisorPid} did not stop`);
  }
} else {
  await reclaimStaleServices({ root, state, onStatus: (message) => output.write(`[dev] ${message}\n`) });
  const current = JSON.parse(readFileSync(statePath, "utf8"));
  if (ownsDevelopmentState(current, state)) rmSync(statePath, { force: true });
}

output.write("[dev] Development services stopped\n");

