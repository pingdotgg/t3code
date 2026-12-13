// oxlint-disable t3code/no-untranslated-copy -- the fork's own copy stays plain English, outside upstream's catalogs (fork/AGENTS.md)
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MachineRoute,
  WS_METHODS,
  type YourMachine,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "~/state/query";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The machines this server links to; the Bots form offers them as places a bot runs. */
export const yourMachines = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:fork:your-machines",
  tag: WS_METHODS.yourMachinesList,
  // Listing asks every linked machine, so a list stays fresh briefly.
  staleTimeMs: 10_000,
});

const ROUTE_KIND: Record<MachineRoute["kind"], string> = {
  tailnet: "Tailscale",
  lan: "Local network",
  loopback: "This computer",
  public: "Internet",
};

const OS_NAME: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

const HEALTH: Record<YourMachine["health"], { readonly text: string; readonly dot: string }> = {
  reachable: { text: "Online", dot: "bg-success" },
  unreachable: { text: "Unreachable", dot: "bg-muted-foreground/30" },
  expired: { text: "Link expired", dot: "bg-destructive" },
};

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

const seenText = (machine: YourMachine, now: DateTime.Utc) => {
  if (machine.lastSeenAt === null) return "Never reached";
  const minutes = Math.round(
    (DateTime.toEpochMillis(machine.lastSeenAt) - DateTime.toEpochMillis(now)) / 60_000,
  );
  if (minutes > -1) return "Seen just now";
  if (minutes > -60) return `Last seen ${relative.format(minutes, "minute")}`;
  if (minutes > -60 * 48) return `Last seen ${relative.format(Math.round(minutes / 60), "hour")}`;
  return `Last seen ${relative.format(Math.round(minutes / 1440), "day")}`;
};

function MachineRow({
  machine,
  now,
}: {
  readonly machine: YourMachine;
  readonly now: DateTime.Utc;
}) {
  const health = HEALTH[machine.health];
  const route = machine.route ?? machine.routes[0] ?? null;
  const details = [
    machine.platform === null
      ? null
      : `${OS_NAME[machine.platform.os] ?? machine.platform.os} ${machine.platform.arch}`,
    machine.serverVersion === null ? null : `v${machine.serverVersion}`,
    machine.alwaysOn === null ? null : machine.alwaysOn ? "Always on" : "Often offline",
    seenText(machine, now),
  ].filter((part) => part !== null);
  const missing = machine.missingCapabilities ?? [];
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={health.text}
              dotClassName={health.dot}
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground">{machine.label}</h3>
            <span className="text-xs text-muted-foreground">{health.text}</span>
          </div>
          <p className="text-xs text-muted-foreground">{details.join(" · ")}</p>
          {route === null ? null : (
            <p className="truncate text-xs text-muted-foreground/80">
              {machine.route === null ? "Tried " : "Via "}
              {ROUTE_KIND[route.kind]} · {route.url}
              {machine.routes.length > 1 ? ` (+${machine.routes.length - 1} more)` : null}
            </p>
          )}
          {missing.length === 0 ? null : (
            <p className="truncate text-xs text-muted-foreground/80">
              Lacks {missing.length} {missing.length === 1 ? "feature" : "features"} this server
              has: {missing.join(", ")}
            </p>
          )}
          {machine.lastError === null ? null : (
            <p className="text-xs text-destructive">{machine.lastError}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Every machine this server links to, with how it reaches each and what each runs. */
export function YourMachinesSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const machines = useEnvironmentQuery(yourMachines({ environmentId, input: {} }));
  const now = DateTime.makeUnsafe(useNowMinute());
  // As Linked environments does: showing the page asks again, never a timer.
  useLiveRefresh(
    () => {
      if (!machines.isPending) machines.refresh();
    },
    { key: `your-machines:${environmentId}`, intervalMs: null, refreshOnShow: true },
  );
  const data = machines.data;
  return (
    <SettingsSection title="Your machines">
      {machines.error ? (
        <SettingsRow title="Could not load your machines" description={machines.error} />
      ) : data === null ? (
        <SettingsRow title="Loading your machines…" role="status" />
      ) : !data.enabled ? (
        <SettingsRow
          title="Linked environments is off"
          description="Turn on Linked environments in Settings → Labs, then link each of your other machines here with a pairing code from it."
        />
      ) : data.machines.length === 0 ? (
        <SettingsRow
          title="No machines linked yet"
          description="Link another machine with a pairing code from it (its Settings → Connections): use Link under Linked environments. It then shows here with its route, version and health."
        />
      ) : (
        data.machines.map((machine) => (
          <MachineRow key={machine.environmentId} machine={machine} now={now} />
        ))
      )}
    </SettingsSection>
  );
}
