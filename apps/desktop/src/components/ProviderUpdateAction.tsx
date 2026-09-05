import { useCallback, useEffect, useState } from "react";
import type { ProviderProfile, ProviderUpdateStatus } from "../contract/types";
import { ipc } from "../ipc";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Icons } from "./Icons";

export function ProviderUpdateActionView({
  profile,
  status,
  checking,
  updating,
  onUpdate,
}: {
  profile: ProviderProfile;
  status?: ProviderUpdateStatus;
  checking: boolean;
  updating: boolean;
  onUpdate: () => void;
}) {
  const available = status?.state === "available";
  const failed = status?.state === "failed";
  const versionRange = status?.currentVersion && status.latestVersion
    ? ` from ${status.currentVersion} to ${status.latestVersion}`
    : "";

  return (
    <div className="pointer-events-auto relative z-10 flex size-7 shrink-0 items-center justify-center text-muted-foreground" aria-live="polite">
      {(checking || updating) && (
        <Spinner aria-label={updating ? `Updating ${profile.displayName}` : `Checking ${profile.displayName} for updates`} />
      )}
      {!checking && !updating && available && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-primary"
          aria-label={`Update ${profile.displayName}${versionRange}`}
          title={`Update ${profile.displayName}${versionRange}`}
          onClick={onUpdate}
        >
          <Icons.download />
        </Button>
      )}
      {!checking && !updating && failed && (
        <span title={status.message}>
          <Icons.warning aria-label={`${profile.displayName} update check failed`} />
        </span>
      )}
    </div>
  );
}

export function ProviderUpdateAction({
  profile,
  onUpdated,
}: {
  profile: ProviderProfile;
  onUpdated: () => Promise<void>;
}) {
  const [status, setStatus] = useState<ProviderUpdateStatus>();
  const [checking, setChecking] = useState(true);
  const [updating, setUpdating] = useState(false);
  const profileContext = JSON.stringify({
    id: profile.id,
    executablePath: profile.executablePath ?? "",
    homeDirectory: profile.homeDirectory ?? "",
    environment: Object.entries(profile.environment).sort(([left], [right]) => left.localeCompare(right)),
  });

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setStatus(await ipc.providerUpdateStatus(profile.id));
    } catch (error) {
      setStatus({
        profileID: profile.id,
        state: "failed",
        message: String(error),
      });
    } finally {
      setChecking(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void check();
  }, [check, profileContext]);

  const update = async () => {
    setUpdating(true);
    try {
      const result = await ipc.updateProvider(profile.id);
      setStatus(result);
      if (result.state === "upToDate") {
        await Promise.all([onUpdated(), check()]);
      }
    } catch (error) {
      setStatus((current) => ({
        profileID: profile.id,
        state: "failed",
        currentVersion: current?.currentVersion,
        message: String(error),
      }));
    } finally {
      setUpdating(false);
    }
  };

  return (
    <ProviderUpdateActionView
      profile={profile}
      status={status}
      checking={checking}
      updating={updating}
      onUpdate={() => void update()}
    />
  );
}
