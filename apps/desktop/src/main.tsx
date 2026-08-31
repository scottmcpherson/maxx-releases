import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { Toaster } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { installBrowserPreviewBridge } from "./previewBridge";
import "streamdown/styles.css";
import "./streamdown.css";
import "./styles.css";
import { installRendererPerformanceTelemetry, recordRendererMeasure } from "./rendererTelemetry";
import { ipc } from "./ipc";
import { initializeTheme } from "./themes";

const rendererBootstrapStartedAt = performance.now();
initializeTheme();
installRendererPerformanceTelemetry();
const startupLongTaskObserver = typeof PerformanceObserver === "undefined"
  ? null
  : new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= 50) void ipc.startupLongTask(entry.startTime, entry.duration).catch(() => undefined);
      }
    });
startupLongTaskObserver?.observe({ type: "longtask", buffered: true });
window.setTimeout(() => startupLongTaskObserver?.disconnect(), 10_000);
installBrowserPreviewBridge();

/** Show custom scrollbars only while an element is actively scrolling. */
const scrollHideTimers = new WeakMap<Element, number>();
document.addEventListener(
  "scroll",
  (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    target.classList.add("is-scrolling");
    const previous = scrollHideTimers.get(target);
    if (previous !== undefined) window.clearTimeout(previous);
    scrollHideTimers.set(
      target,
      window.setTimeout(() => {
        target.classList.remove("is-scrolling");
        scrollHideTimers.delete(target);
      }, 900),
    );
  },
  { capture: true, passive: true },
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <TooltipProvider delay={400}>
      <Toaster>
        <App />
      </Toaster>
    </TooltipProvider>
  </React.StrictMode>,
);
void ipc.startupMilestone("reactMount").catch(() => undefined);

requestAnimationFrame(() => requestAnimationFrame(() => {
  recordRendererMeasure("maxx.renderer.bootstrap", rendererBootstrapStartedAt);
  void ipc.startupMilestone("firstFrame").catch(() => undefined);
}));
