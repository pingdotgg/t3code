import { secondTick } from "@t3tools/client-runtime/clock";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type HostMonitorMode,
} from "@t3tools/contracts";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { AppRouteModal, AppRouteModalClose } from "../../components/AppRouteModal";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentScopeDenied } from "../../state/session";
import { HostMonitorCards } from "./HostMonitorCards";
import { HostMonitorProcessTable } from "./HostMonitorProcessTable";
import { buildProcessTree, formatDuration } from "./hostMonitor.logic";
import { isSnapshotStale, type ReceivedSnapshot, useHostMonitorSnapshot } from "./hostMonitorState";

const MODES: ReadonlyArray<{ readonly value: HostMonitorMode; readonly label: string }> = [
  { value: "live", label: "Live" },
  { value: "ewma30s", label: "30s" },
  { value: "ewma5m", label: "5m" },
];

const UNAVAILABLE_TEXT = "System monitor is unavailable on this host.";

export function HostMonitorPage() {
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironment();
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  // A hosted web app has connected environments but no primary one.
  const environment =
    environments.find((entry) => entry.environmentId === selectedId) ??
    primary ??
    environments.find((entry) => entry.connection.phase === "connected") ??
    environments[0] ??
    null;
  const environmentId = environment?.environmentId ?? null;
  const switcher =
    environments.length > 1 && environment !== null ? (
      <Select
        value={environment.environmentId}
        onValueChange={(value) => {
          if (value !== null) setSelectedId(value);
        }}
      >
        <SelectTrigger
          size="sm"
          aria-label="Environment"
          className="w-full min-w-0 sm:w-auto sm:max-w-48"
        >
          <SelectValue>{environment.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {environments.map((entry) => (
            <SelectItem key={entry.environmentId} value={entry.environmentId}>
              {entry.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;
  return (
    <AppRouteModal label="System">
      <HostMonitorBody
        key={environmentId ?? ""}
        environmentId={environmentId}
        environmentLabel={environment?.label ?? null}
        switcher={switcher}
      />
    </AppRouteModal>
  );
}

/** The time since the shown sample arrived, shown while paused, after a failed poll, or once stale. */
function LastUpdated({
  shown,
  paused,
  pollFailed,
}: {
  shown: ReceivedSnapshot;
  paused: boolean;
  pollFailed: boolean;
}) {
  const now = useSyncExternalStore(secondTick.subscribe, secondTick.getSnapshot);
  if (!paused && !isSnapshotStale(shown, pollFailed, now)) return null;
  return (
    <p className="shrink-0 border-b bg-muted/30 px-4 py-1 text-xs text-muted-foreground tabular-nums sm:px-5">
      {`Last updated ${formatDuration(Math.max(0, (now - shown.receivedAt) / 1000))} ago`}
    </p>
  );
}

function CenteredText({ children }: { children: string }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4">
      <p className="py-16 text-center text-sm text-muted-foreground">{children}</p>
    </div>
  );
}

function HostMonitorBody({
  environmentId,
  environmentLabel,
  switcher,
}: {
  environmentId: EnvironmentId | null;
  environmentLabel: string | null;
  switcher: ReactNode;
}) {
  const [mode, setMode] = useState<HostMonitorMode>("live");
  const [paused, setPaused] = useState(false);
  // The snapshot shown while paused, and until the first answer after resuming.
  const [held, setHeld] = useState<ReceivedSnapshot | null>(null);
  const denied = useEnvironmentScopeDenied(environmentId, AuthEnvironmentMaintainScope);
  const view = useHostMonitorSnapshot(denied || paused ? null : environmentId);
  if (!paused && held !== null && view.status !== "loading") {
    setHeld(null);
  }
  const shown: ReceivedSnapshot | null = paused
    ? held
    : view.status === "ready"
      ? view
      : view.status === "loading"
        ? held
        : null;
  const forest = shown === null ? [] : buildProcessTree(shown.snapshot.processes, mode);

  // A failed first request has no snapshot to show; polling keeps retrying behind this text.
  const unavailableText =
    environmentId === null || denied || (shown === null && view.stale)
      ? UNAVAILABLE_TEXT
      : view.status === "unavailable"
        ? view.reason
        : null;
  const togglePaused = () => {
    if (!paused) setHeld(shown);
    setPaused(!paused);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-2 border-b ps-5 pe-2 max-sm:gap-y-2 max-sm:py-2 sm:min-h-12">
        <h1 className="shrink-0 text-sm font-medium">System</h1>
        {/* On a phone the host gets its own row, so it stays readable. */}
        <div className="flex min-w-0 flex-1 items-center max-sm:order-last max-sm:basis-full max-sm:pe-3">
          {switcher ?? (
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {environmentLabel}
            </span>
          )}
        </div>
        <ToggleGroup
          className="max-sm:ms-auto"
          value={[mode]}
          onValueChange={(next) => {
            const value = MODES.find((entry) => entry.value === next[0]);
            if (value) setMode(value.value);
          }}
        >
          {MODES.map((entry) => (
            <Toggle key={entry.value} value={entry.value}>
              {entry.label}
            </Toggle>
          ))}
        </ToggleGroup>
        <Button
          size="xs"
          variant="ghost"
          disabled={unavailableText !== null || shown === null}
          onClick={togglePaused}
        >
          {paused ? "Resume" : "Pause"}
        </Button>
        <AppRouteModalClose />
      </header>
      {unavailableText !== null ? (
        <CenteredText>{unavailableText}</CenteredText>
      ) : shown === null ? (
        <CenteredText>Collecting system metrics...</CenteredText>
      ) : (
        <>
          <LastUpdated shown={shown} paused={paused} pollFailed={view.stale} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto md:grid md:grid-cols-[17rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
            <HostMonitorCards snapshot={shown.snapshot} mode={mode} />
            <HostMonitorProcessTable
              forest={forest}
              memoryTotalBytes={shown.snapshot.memoryTotalBytes}
            />
          </div>
        </>
      )}
    </div>
  );
}
