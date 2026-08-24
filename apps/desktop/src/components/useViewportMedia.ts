import { useEffect, useRef, useState, type RefObject } from "react";
import { rendererSafeModeEnabled } from "../rendererRecovery";

const MEDIA_VIEWPORT_MARGIN = "600px 0px";

/** Activates media only near the transcript viewport; activation is one-way until eviction. */
export function useViewportMedia(): [RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    if (rendererSafeModeEnabled) return;
    const element = ref.current;
    if (!element || active) return;
    if (typeof IntersectionObserver === "undefined") {
      setActive(true);
      return;
    }
    const root = element.closest("[data-chat-scroll-viewport]");
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setActive(true);
      observer.disconnect();
    }, { root, rootMargin: MEDIA_VIEWPORT_MARGIN });
    observer.observe(element);
    return () => observer.disconnect();
  }, [active]);

  return [ref, active];
}
