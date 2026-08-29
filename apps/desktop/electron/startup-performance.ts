import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

export const startupMilestoneNames = [
  "electronProcessEntry",
  "electronReady",
  "browserWindowCreation",
  "rendererNavigationStart",
  "domReady",
  "reactMount",
  "firstFrame",
  "shellInteractive",
  "rustRuntimeReady",
  "initialWorkspaceDataReady",
] as const;

export type StartupMilestoneName = (typeof startupMilestoneNames)[number];

const allowedMilestones = new Set<string>(startupMilestoneNames);
const processStartedAt = performance.now();
const moduleEntryEpochMs = performance.timeOrigin + processStartedAt;
const requestedLaunchEpochMs = Number(
  process.argv.find((argument) => argument.startsWith("--performance-launched-at="))
    ?.slice("--performance-launched-at=".length),
);
const measurementOriginEpochMs = Number.isFinite(requestedLaunchEpochMs)
  && requestedLaunchEpochMs > 0
  && requestedLaunchEpochMs <= moduleEntryEpochMs
  ? requestedLaunchEpochMs
  : moduleEntryEpochMs;
const elapsedSinceOrigin = (): number => Math.round(
  (moduleEntryEpochMs - measurementOriginEpochMs + performance.now() - processStartedAt) * 10,
) / 10;
const milestones: Partial<Record<StartupMilestoneName, number>> = {
  electronProcessEntry: elapsedSinceOrigin(),
};
const longTasks: Array<{ startTimeMs: number; durationMs: number }> = [];

export function isStartupMilestoneName(value: unknown): value is StartupMilestoneName {
  return typeof value === "string" && allowedMilestones.has(value);
}

export function recordStartupMilestone(name: StartupMilestoneName): number {
  const existing = milestones[name];
  if (existing !== undefined) return existing;
  const elapsedMs = elapsedSinceOrigin();
  milestones[name] = elapsedMs;
  return elapsedMs;
}

export function startupMilestones(): Partial<Record<StartupMilestoneName, number>> {
  return { ...milestones };
}

export function recordStartupLongTask(startTimeMs: number, durationMs: number): void {
  if (!Number.isFinite(startTimeMs) || !Number.isFinite(durationMs) || durationMs < 50 || longTasks.length >= 100) return;
  longTasks.push({
    startTimeMs: Math.round(startTimeMs * 10) / 10,
    durationMs: Math.round(durationMs * 10) / 10,
  });
}

export function startupLongTasks(): Array<{ startTimeMs: number; durationMs: number }> {
  return longTasks.map((task) => ({ ...task }));
}

export function writeStartupReport(
  outputPath: string,
  context: Record<string, string | number | boolean | null>,
): void {
  const resolved = path.resolve(outputPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    pid: process.pid,
    context,
    milestones: startupMilestones(),
    longTasks: startupLongTasks(),
  }, null, 2)}\n`);
  renameSync(temporary, resolved);
}
