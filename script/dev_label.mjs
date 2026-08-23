import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDevInstance, setDevInstanceLabel } from "./dev_instance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const current = loadDevInstance(root);
const requestedLabel = process.argv.slice(2).join(" ").trim();

if (current.primary) {
  throw new Error("The primary checkout keeps the default Maxx Preview identity");
}
if (!requestedLabel) {
  throw new Error("Usage: pnpm dev:label <short-purpose>");
}

const label = setDevInstanceLabel(root, requestedLabel);
const instance = loadDevInstance(root);
process.stdout.write(`MAXX_DEV_LABEL ${JSON.stringify({ label, previewName: instance.previewName, root })}\n`);
