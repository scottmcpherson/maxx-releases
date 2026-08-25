import { useSyncExternalStore } from "react";
import { relativeTime } from "../relativeTime";
import {
  relativeTimeClockSnapshot,
  subscribeRelativeTimeClock,
} from "../relativeTimeClock";

export function RelativeTime({
  appleSeconds,
  className,
}: {
  appleSeconds: number;
  className?: string;
}) {
  const now = useSyncExternalStore(
    subscribeRelativeTimeClock,
    relativeTimeClockSnapshot,
    relativeTimeClockSnapshot,
  );
  return <span className={className}>{relativeTime(appleSeconds, now)}</span>;
}
