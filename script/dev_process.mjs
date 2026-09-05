import { execFileSync } from "node:child_process";
import path from "node:path";

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function inspectProcess(pid) {
  if (!processAlive(pid)) return null;
  if (process.platform === "win32") {
    return { pid, processGroupID: pid, command: "" };
  }
  try {
    const output = execFileSync(
      "ps",
      ["-p", String(pid), "-o", "pid=,pgid=,command="],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const match = output.match(/^\s*(\d+)\s+(\d+)\s+([\s\S]+)$/u);
    if (!match) return null;
    return {
      pid: Number(match[1]),
      processGroupID: Number(match[2]),
      command: match[3],
      cwd: execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").find((line) => line.startsWith("n"))?.slice(1),
      startedAt: execFileSync("ps", ["-p", String(pid), "-o", "lstart="],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
    };
  } catch {
    return null;
  }
}

export function validateManagedServiceProcess({ root, state, name, pid }, inspect = inspectProcess) {
  const processInfo = inspect(pid);
  if (!processInfo) return { state: "stopped", processInfo: null };
  const wrapperPath = path.join(path.resolve(root), "script", "dev_service.mjs");
  const expectedTokens = [
    wrapperPath,
    "--service",
    name,
    "--supervisor-pid",
    String(state.supervisorPid),
    "--root",
    path.resolve(root),
  ];
  const valid = process.platform === "win32"
    ? expectedTokens.every((token) => processInfo.command.includes(token))
    : processInfo.processGroupID === pid
      && expectedTokens.every((token) => processInfo.command.includes(token));
  return { state: valid ? "managed" : "foreign", processInfo };
}

function signalProcessGroup(processGroupID, signal) {
  try {
    if (process.platform === "win32") process.kill(processGroupID, signal);
    else process.kill(-processGroupID, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function waitUntilStopped(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !processAlive(pid);
}

export async function terminateManagedProcessGroup(pid, gracefulTimeoutMs = 3_000) {
  signalProcessGroup(pid, "SIGTERM");
  if (await waitUntilStopped(pid, gracefulTimeoutMs)) return;
  signalProcessGroup(pid, "SIGKILL");
  await waitUntilStopped(pid, 1_000);
}

export async function reclaimStaleServices({ root, state, onStatus = () => {} }) {
  if (!state || path.resolve(state.root || "") !== path.resolve(root)) {
    throw new Error("Refusing to reclaim a development session for another checkout");
  }
  const services = Object.entries(state.services || {});
  const validated = services.map(([name, service]) => {
    const pid = service?.pid;
    const result = validateManagedServiceProcess({ root, state, name, pid });
    return { name, pid, ...result };
  });
  const foreign = validated.find((service) => service.state === "foreign");
  if (foreign) {
    throw new Error(
      `Refusing to stop unverified stale ${foreign.name} process ${foreign.pid}`,
    );
  }
  for (const service of validated) {
    if (service.state !== "managed") continue;
    onStatus(`Stopping stale ${service.name} process group ${service.pid}`);
    await terminateManagedProcessGroup(service.pid);
  }
}


export function validateSupervisorProcess({ root, state }, inspect = inspectProcess) {
  const info = inspect(state?.supervisorPid);
  if (!info) return { state: "stopped", processInfo: null };
  const script = path.join(path.resolve(root), "script", "dev.mjs");
  const executable = state.supervisorExecutable;
  const commands = [executable, path.basename(executable || "")].flatMap((binary) =>
    [script, "script/dev.mjs"].flatMap((entry) => [`${binary} ${entry}`, `${binary} ${entry} --no-mobile`]));
  const valid = path.resolve(state.root || "") === path.resolve(root)
    && info.cwd === path.resolve(root)
    && typeof state.supervisorStartedAt === "string"
    && state.supervisorStartedAt === info.startedAt
    && commands.includes(info.command);
  return { state: valid ? "managed" : "foreign", processInfo: info };
}

export function ownsDevelopmentState(current, owner) {
  return current?.supervisorPid === owner.supervisorPid
    && current?.startedAt === owner.startedAt && current?.root === owner.root;
}
