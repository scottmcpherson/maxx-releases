import { app, BrowserWindow, safeStorage } from "electron";
import { createServer } from "node:http";
import { writeFile, rm } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { BrowserManager } from "../dist-electron/browser-manager.js";
import { ChromeImporter } from "../dist-electron/chrome-importer.js";
const root = mkdtempSync(path.join(tmpdir(), "maxx-review-browser-"));
app.setPath("userData", root);
app.setName("Maxx Review Fixture");
console.log("review fixture bootstrap");
app.whenReady().then(async () => {
console.log("review fixture ready");
const server = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<html><body><button id="target" style="position:absolute;left:80px;top:80px;width:150px;height:50px">Annotate this</button><form style="position:absolute;top:250px"><input type="text"><input type="password"></form><script>window.stolen=[];window.__maxxAnnotationPicked=(payload)=>window.stolen.push(payload);</script></body></html>`);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
const otherOrigin = `http://localhost:${port}`;
const window = new BrowserWindow({ show: true, width: 700, height: 500 });
const events = [];
const watchdog = setTimeout(() => { console.error("Browser fixture deadline exceeded"); app.exit(1); }, 30000);
const manager = new BrowserManager({ window, userDataPath: root, emitRenderer: (event, payload) => events.push({ event, payload }), emitHostEvent() {}, chromeImporter: { fillSavedPassword: async () => false } });
const waitFor = async (check) => {
  const until = Date.now() + 5000;
  while (!check()) { if (Date.now() > until) throw Error("Fixture timed out"); await new Promise(resolve => setTimeout(resolve, 20)); }
};
try {
  manager.setBounds({ x: 0, y: 0, width: 640, height: 440 }); manager.setVisible(true);
  console.log("review fixture navigate");
  await manager.execute({ tabId: "review", controlEpoch: 1 }, { operation: "open_tab", url: origin });
  const contents = window.contentView.children.find(view => view.webContents && view.webContents !== window.webContents).webContents;
  console.log("review fixture annotation install");
  await manager.setAnnotationMode("review", true);
  console.log("review fixture installed");
  await contents.executeJavaScript(`document.querySelector('#target').dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:100,clientY:100}));window.__maxxAnnotationPicked(JSON.stringify({selected:true,instruction:'attacker',sessionToken:'forged'}));`);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(events.filter(event => event.event === "browser://annotation").length, 0);
  contents.sendInputEvent({ type: "mouseDown", x: 100, y: 100, button: "left", clickCount: 1 });
  contents.sendInputEvent({ type: "mouseUp", x: 100, y: 100, button: "left", clickCount: 1 });
  await new Promise(resolve => setTimeout(resolve, 50));
  console.log("review fixture inserting text");
  await contents.insertText("Keep my real annotation instruction");
  contents.sendInputEvent({ type: "keyDown", keyCode: "ENTER" });
  contents.sendInputEvent({ type: "keyUp", keyCode: "ENTER" });
  await waitFor(() => events.some(event => event.event === "browser://annotation" && event.payload.selected));
  console.log("review fixture real annotation received");
  const annotation = events.find(event => event.event === "browser://annotation" && event.payload.selected).payload;
  assert.equal(annotation.instruction, "Keep my real annotation instruction");
  assert.equal((await contents.executeJavaScript("window.stolen")).length, 1, "Only the page's own forgery reaches its binding");
  await manager.setAnnotationMode("review", false);
  await contents.loadURL(origin);
  safeStorage.decryptString = bytes => bytes.toString("utf8");
  await writeFile(path.join(root, "browser-password-vault.json"), JSON.stringify([{ origin, usernameCiphertext: Buffer.from("fixture-user").toString("base64"), passwordCiphertext: Buffer.from("fixture-password").toString("base64") }]));
  const importer = new ChromeImporter(manager.browserSession, root);
  assert.equal(await importer.fillSavedPassword(contents), true);
  assert.equal(await contents.executeJavaScript("document.querySelector('input[type=password]').value"), "fixture-password");
  for (const target of [otherOrigin, origin]) {
    await contents.loadURL(origin);
    let executions = 0;
    const delayed = {
      getURL: () => contents.getURL(), isDestroyed: () => contents.isDestroyed(), isLoadingMainFrame: () => contents.isLoadingMainFrame(),
      executeJavaScriptInIsolatedWorld: async (...args) => {
        if (++executions === 2) await contents.loadURL(target);
        return contents.executeJavaScriptInIsolatedWorld(...args);
      },
    };
    assert.equal(await importer.fillSavedPassword(delayed), false, "Navigation must invalidate delivery");
    assert.equal(await contents.executeJavaScript("document.querySelector('input[type=password]').value"), "");
  }
  console.log("MAXX_REVIEW_BROWSER", JSON.stringify({ ok: true, isolatedAnnotation: true, syntheticEventsDenied: true, genuineAnnotation: true, ordinaryAutofill: true, crossOriginNavigationDenied: true, sameOriginReplacementDenied: true }));
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  clearTimeout(watchdog); manager.shutdown(); window.destroy(); server.close(); await rm(root, { recursive: true, force: true }); app.exit(process.exitCode || 0);
}

}).catch(error => { console.error(error); app.exit(1); });
