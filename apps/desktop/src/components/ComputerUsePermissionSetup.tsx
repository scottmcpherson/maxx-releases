import type {
  ComputerUsePermission,
  ComputerUseStatus,
  ComputerUseTestResult,
} from "../contract/types";
import { Icons } from "./Icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

interface ComputerUsePermissionSetupProps {
  status: ComputerUseStatus | null;
  busyPermission: ComputerUsePermission | null;
  checking: boolean;
  testResult: ComputerUseTestResult | null;
  onRequestPermission: (permission: ComputerUsePermission) => void;
  onRelaunch: () => void;
  onTest: () => void;
}

const permissionRows: Array<{
  permission: ComputerUsePermission;
  title: string;
  description: string;
}> = [
  {
    permission: "accessibility",
    title: "Accessibility",
    description: "Allows Maxx to inspect controls, click, type, scroll, and move windows.",
  },
  {
    permission: "screenRecording",
    title: "Screen access",
    description: "Allows Maxx to see the screen. Maxx does not save a recording unless you separately enable trajectory recording.",
  },
];

export function nextComputerUsePermission(
  status: ComputerUseStatus | null,
): ComputerUsePermission | null {
  if (!status?.permissions.accessibility) return "accessibility";
  if (!status.permissions.screenRecording) return "screenRecording";
  return null;
}

export function ComputerUsePermissionSetup({
  status,
  busyPermission,
  checking,
  testResult,
  onRequestPermission,
  onRelaunch,
  onTest,
}: ComputerUsePermissionSetupProps) {
  const nextPermission = nextComputerUsePermission(status);
  const completed = permissionRows.filter(({ permission }) => status?.permissions[permission]).length;
  const ready = completed === permissionRows.length;

  return (
    <Card
      className="block shrink-0 overflow-hidden py-0"
      aria-label="Computer Use permission setup"
    >
      <CardContent className="p-0">
        <div className="flex items-start justify-between gap-3 border-b border-border/50 p-3">
          <div className="flex min-w-0 gap-3">
            <span
              className={cn(
                "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full",
                ready ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-primary/10 text-primary",
              )}
              aria-hidden="true"
            >
              {ready ? <Icons.check size={18} /> : <Icons.lock size={17} />}
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-medium">{ready ? "Computer Use is ready" : "Finish Computer Use setup"}</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {ready
                  ? "Maxx has both macOS permissions."
                  : "macOS requires two permissions. Maxx checks them automatically while this page is open."}
              </p>
            </div>
          </div>
          <Badge variant={ready ? "default" : "secondary"} aria-live="polite">
            {completed} of {permissionRows.length}
          </Badge>
        </div>

        {permissionRows.map(({ permission, title, description }, index) => {
          const granted = Boolean(status?.permissions[permission]);
          const active = permission === nextPermission;
          const locked = permission === "screenRecording" && !status?.permissions.accessibility;
          return (
            <div
              className={cn(
                "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b border-border/50 p-3",
                active && "bg-primary/[0.035]",
              )}
              data-permission={permission}
              key={permission}
            >
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border text-xs font-medium",
                  granted
                    ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    : active
                      ? "border-primary/30 bg-primary/10 text-primary"
                      : "border-border bg-muted text-muted-foreground",
                )}
                aria-hidden="true"
              >
                {granted ? <Icons.check size={14} /> : index + 1}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <strong className="text-sm font-medium">{title}</strong>
                  <span className="sr-only" aria-live="polite">{granted ? "Allowed" : "Not allowed"}</span>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {locked ? "Complete Accessibility first. " : ""}{description}
                </p>
              </div>
              {granted ? (
                <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" variant="outline">
                  Allowed
                </Badge>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant={active ? "default" : "secondary"}
                  disabled={Boolean(busyPermission) || locked}
                  onClick={() => onRequestPermission(permission)}
                >
                  {busyPermission === permission ? "Opening…" : `Set Up ${title}`}
                </Button>
              )}
            </div>
          );
        })}

        {ready ? (
          <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/25 p-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Check that the embedded runtime can see a display and use Maxx’s signed permission identity.
            </p>
            <Button type="button" size="sm" disabled={checking} onClick={onTest}>
              {checking ? "Checking…" : "Check Computer Use"}
            </Button>
          </div>
        ) : nextPermission === "screenRecording" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/25 p-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Already enabled screen access? macOS may need to reopen Maxx before the change takes effect.
            </p>
            <Button type="button" size="sm" variant="secondary" onClick={onRelaunch}>
              Restart Maxx
            </Button>
          </div>
        ) : null}

        {testResult ? (
          <Alert className="rounded-none border-x-0 border-b-0" variant={testResult.ok ? "default" : "destructive"}>
            {testResult.ok ? <Icons.check aria-hidden="true" /> : <Icons.warning aria-hidden="true" />}
            <AlertDescription>{testResult.message}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
