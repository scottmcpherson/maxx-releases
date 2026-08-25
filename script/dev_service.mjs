import { spawn } from "node:child_process";
import { closeSync, createReadStream, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { createSafeOutput } from "./safe_output.mjs";
import { processAlive } from "./dev_process.mjs";

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const separator = process.argv.indexOf("--");
const supervisorPid = Number(argumentValue("--supervisor-pid"));
const serviceName = argumentValue("--service");
const expectedRoot = argumentValue("--root");
const workingDirectory = argumentValue("--cwd");
const logPath = argumentValue("--log");
const command = separator >= 0 ? process.argv[separator + 1] : null;
const commandArguments = separator >= 0 ? process.argv.slice(separator + 2) : [];

if (!Number.isInteger(supervisorPid) || supervisorPid <= 0 || !serviceName
  || !expectedRoot || !workingDirectory || !logPath || !command) {
  throw new Error("Invalid Maxx development-service wrapper arguments");
}

mkdirSync(path.dirname(logPath), { recursive: true });
const logFile = openSync(logPath, "a");
const stdout = createSafeOutput(process.stdout);
const stderr = createSafeOutput(process.stderr);
let stopping = false;
let forceTimer = null;
let parentTimer = null;
const parentControl = createReadStream("", { fd: 3, autoClose: false });

function appendLog(value) {
  try {
    writeSync(logFile, value);
  } catch {
    // A development log failure must not strand or crash the managed service.
  }
}

function relay(output, chunk) {
  const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  appendLog(value);
  output.write(value);
}

function wrapperLog(message) {
  const value = `[dev:${serviceName}] ${message}\n`;
  appendLog(value);
  stderr.write(value);
}

const child = spawn(command, commandArguments, {
  cwd: workingDirectory,
  env: process.env,
  stdio: ["ignore", "pipe", "pipe"],
});

child.stdout.on("data", (chunk) => relay(stdout, chunk));
child.stderr.on("data", (chunk) => relay(stderr, chunk));
child.once("error", (error) => {
  wrapperLog(`failed to start: ${error.message}`);
  beginShutdown("start failure", 1);
});
child.once("close", (code, signal) => {
  if (parentTimer) clearInterval(parentTimer);
  if (forceTimer) clearTimeout(forceTimer);
  closeSync(logFile);
  process.exit(stopping ? process.exitCode || 0 : code ?? (signal ? 1 : 0));
});

function signalOwnProcessGroup(signal) {
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-process.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") wrapperLog(`could not send ${signal}: ${error.message}`);
  }
}

function beginShutdown(reason, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  if (parentTimer) clearInterval(parentTimer);
  wrapperLog(`stopping after ${reason}`);
  signalOwnProcessGroup("SIGTERM");
  forceTimer = setTimeout(() => signalOwnProcessGroup("SIGKILL"), 3_000);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => beginShutdown(signal));
}

parentControl.resume();
parentControl.once("end", () => beginShutdown("supervisor control pipe closed"));
parentControl.once("close", () => beginShutdown("supervisor control pipe closed"));
parentControl.once("error", () => beginShutdown("supervisor control pipe failed"));

process.on("uncaughtException", (error) => {
  wrapperLog(`wrapper failure: ${error.stack || error.message}`);
  beginShutdown("uncaught exception", 1);
});

parentTimer = setInterval(() => {
  if (!processAlive(supervisorPid)) beginShutdown("supervisor exit");
}, 500);

wrapperLog(`started service ${child.pid} for supervisor ${supervisorPid}`);
