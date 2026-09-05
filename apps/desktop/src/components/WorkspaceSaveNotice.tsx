import { useEffect, useRef, useState } from "react";
import { ipc } from "../ipc";
import { useAppStore } from "../store/appStore";

/** Save errors stay visible until that host confirms a durable write. */
export function WorkspaceSaveNotice() {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const revisions = useRef<Record<string, number>>({});
  const connectedHosts = useAppStore((state) => JSON.stringify(
    state.hostStatus?.remotes.filter((host) => host.connected).map((host) => host.id) ?? [],
  ));
  useEffect(() => {
    let disposed = false;
    const subscriptions: Array<() => void> = [];
    const update = (host: string, error: string | null) => {
      if (disposed) return;
      revisions.current[host] = (revisions.current[host] ?? 0) + 1;
      setErrors((current) => {
        const next = { ...current };
        if (error) next[host] = error;
        else delete next[host];
        return next;
      });
    };
    const subscribe = (promise: Promise<() => void>) => promise.then((unsubscribe) => {
      if (disposed) unsubscribe();
      else subscriptions.push(unsubscribe);
    });
    // Subscribe before taking snapshots; a newer event wins over an older reply.
    void Promise.all([
      subscribe(ipc.onWorkspacePersistence(({ error }) => update("local", error))),
      subscribe(ipc.onHostEvent((event) => {
        if (event.event === "workspace://persistence") {
          update(event.hostId, (event.payload as { error: string | null }).error);
        }
      })),
    ]).then(() => {
      if (disposed) return;
      for (const host of ["local", ...JSON.parse(connectedHosts) as string[]]) {
        const revision = revisions.current[host] ?? 0;
        void ipc.workspacePersistenceStatus(host).then(({ error }) => {
          if ((revisions.current[host] ?? 0) === revision) update(host, error);
        }).catch(() => {});
      }
    }).catch(() => {});
    return () => { disposed = true; subscriptions.forEach((unsubscribe) => unsubscribe()); };
  }, [connectedHosts]);
  return <div className="absolute inset-x-0 bottom-0 z-50">{Object.entries(errors).map(([host, error]) => (
    <div key={host} role="alert" className="relative z-50 flex items-center gap-3 bg-destructive px-4 py-2 text-sm text-white">
      <span className="min-w-0 flex-1">Unsaved changes{host === "local" ? "" : " on a connected host"}. {error}</span>
      <button type="button" className="shrink-0 underline" onClick={() => {
        void ipc.saveWorkspace(host).catch(() => {});
      }}>Retry save</button>
    </div>
  ))}</div>;
}
