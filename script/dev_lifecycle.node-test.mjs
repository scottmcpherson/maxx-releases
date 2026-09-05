import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { processAlive, validateManagedServiceProcess } from "./dev_process.mjs";
import { createSafeOutput } from "./safe_output.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrapperPath = path.join(root, "script", "dev_service.mjs");

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for development lifecycle condition");
}

function stopGroup(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") process.kill(pid, "SIGKILL");
    else process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function startWrapper(directory, supervisorPid, serviceSource, stdio = ["ignore", "ignore", "ignore", "pipe"]) {
  return spawn(process.execPath, [
    wrapperPath,
    "--supervisor-pid", String(supervisorPid),
    "--service", "fixture",
    "--root", root,
    "--cwd", directory,
    "--log", path.join(directory, "fixture.log"),
    "--",
    process.execPath,
    "-e",
    serviceSource,
    path.join(directory, "service.pid"),
  ], {
    cwd: root,
    detached: process.platform !== "win32",
    stdio,
  });
}

test("safe terminal output disables itself instead of throwing EIO", () => {
  const stream = new EventEmitter();
  stream.write = () => {
    throw Object.assign(new Error("write EIO"), { code: "EIO" });
  };
  const output = createSafeOutput(stream);

  assert.doesNotThrow(() => output.write("diagnostic\n"));
  assert.equal(output.writable, false);
  assert.equal(output.lastError.code, "EIO");
  assert.equal(output.write("ignored\n"), false);
});

test("stale-service validation accepts only this checkout's wrapper group", () => {
  const state = { supervisorPid: 1234 };
  const managedCommand = `${process.execPath} ${wrapperPath} --supervisor-pid 1234 --service renderer --root ${root}`;
  const managed = validateManagedServiceProcess(
    { root, state, name: "renderer", pid: 5678 },
    () => ({ pid: 5678, processGroupID: 5678, command: managedCommand }),
  );
  const foreign = validateManagedServiceProcess(
    { root, state, name: "renderer", pid: 5678 },
    () => ({ pid: 5678, processGroupID: 5678, command: "node /another/worktree/script/dev_service.mjs" }),
  );

  assert.equal(managed.state, "managed");
  assert.equal(foreign.state, "foreign");
});

test("the service wrapper stops its complete group when the supervisor dies", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "maxx-dev-parent-death-"));
  const serviceSource = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);";
  const supervisorSource = [
    "const {spawn}=require('node:child_process');",
    "const fs=require('node:fs');",
    "const [wrapperPath,root,directory,encodedService]=process.argv.slice(1);",
    "const serviceSource=Buffer.from(encodedService,'base64url').toString('utf8');",
    "const child=spawn(process.execPath,[wrapperPath,'--supervisor-pid',String(process.pid),'--service','fixture','--root',root,'--cwd',directory,'--log',directory+'/fixture.log','--',process.execPath,'-e',serviceSource,directory+'/service.pid'],{cwd:root,detached:process.platform!=='win32',stdio:['ignore','ignore','ignore','pipe']});",
    "fs.writeFileSync(directory+'/wrapper.pid',String(child.pid));",
    "setInterval(()=>{},1000);",
  ].join("");
  const supervisor = spawn(process.execPath, [
    "-e",
    supervisorSource,
    wrapperPath,
    root,
    directory,
    Buffer.from(serviceSource).toString("base64url"),
  ], { stdio: "ignore" });
  let wrapperPid = null;
  let servicePid = null;
  try {
    await waitFor(() => {
      try {
        wrapperPid = Number(readFileSync(path.join(directory, "wrapper.pid"), "utf8"));
        servicePid = Number(readFileSync(path.join(directory, "service.pid"), "utf8"));
        return processAlive(wrapperPid) && processAlive(servicePid);
      } catch {
        return false;
      }
    });

    supervisor.kill("SIGKILL");
    await new Promise((resolve) => supervisor.once("close", resolve));
    await waitFor(() => !processAlive(wrapperPid));
    await waitFor(() => !processAlive(servicePid));
  } finally {
    supervisor.kill("SIGKILL");
    stopGroup(wrapperPid);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a closed terminal cannot crash the wrapper and its control pipe still shuts down the service", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "maxx-dev-closed-output-"));
  const serviceSource = "const fs=require('node:fs'); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => { process.stdout.write('tick\\n'); process.stderr.write('tock\\n'); }, 25);";
  const wrapper = startWrapper(directory, process.pid, serviceSource, ["ignore", "pipe", "pipe", "pipe"]);
  let servicePid = null;
  try {
    await waitFor(() => {
      try {
        servicePid = Number(readFileSync(path.join(directory, "service.pid"), "utf8"));
        return processAlive(servicePid);
      } catch {
        return false;
      }
    });

    wrapper.stdout.destroy();
    wrapper.stderr.destroy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(processAlive(wrapper.pid), true);
    assert.equal(processAlive(servicePid), true);

    wrapper.stdio[3].end();
    await waitFor(() => !processAlive(wrapper.pid));
    await waitFor(() => !processAlive(servicePid));
  } finally {
    stopGroup(wrapper.pid);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("supervisor validation rejects PID reuse and cleanup rejects foreign ownership", async () => {
  const { validateSupervisorProcess, ownsDevelopmentState } = await import("./dev_process.mjs");
  const state = { root, supervisorPid: 42, supervisorStartedAt: "today", supervisorExecutable: process.execPath, startedAt: "session-a" };
  const valid = { pid: 42, cwd: root, startedAt: "today", command: `${process.execPath} ${path.join(root, "script/dev.mjs")} --no-mobile` };
  assert.equal(validateSupervisorProcess({ root, state }, () => valid).state, "managed");
  assert.equal(validateSupervisorProcess({ root, state }, () => ({ ...valid, startedAt: "tomorrow" })).state, "foreign");
  assert.equal(validateSupervisorProcess({ root, state }, () => ({ ...valid, command: "node unrelated.js" })).state, "foreign");
  assert.equal(validateSupervisorProcess({ root, state }, () => ({ ...valid, cwd: "/other-checkout" })).state, "foreign");
  assert.equal(ownsDevelopmentState(state, { ...state, supervisorPid: 43 }), false);
  assert.equal(ownsDevelopmentState(state, { ...state, startedAt: "session-b" }), false);
  assert.equal(ownsDevelopmentState(state, state), true);
});
