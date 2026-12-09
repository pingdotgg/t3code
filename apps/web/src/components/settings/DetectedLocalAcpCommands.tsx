import {
  type AcpLocalCommandSuggestion,
  type EnvironmentId,
  type ProviderInstanceConfig,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ScrollArea } from "../ui/scroll-area";
import { filterDetectedLocalAcpCommands } from "./AddProviderInstanceDialog.logic";
import { providerClients } from "./providerDriverMeta";

const FIRST_CLASS_REGISTRY_AGENT_IDS = new Set(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

export function useDetectedLocalAcpCommands(environmentId: EnvironmentId, enabled: boolean) {
  return useEnvironmentQuery(
    enabled ? serverEnvironment.listLocalAcpCommands({ environmentId, input: {} }) : null,
    useMessages(),
  );
}

export function DetectedLocalAcpCommands({
  commands,
  providerInstances,
  onSelect,
}: {
  readonly commands: ReadonlyArray<AcpLocalCommandSuggestion> | null;
  readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly onSelect: (command: AcpLocalCommandSuggestion) => void;
}) {
  const gt = useGT();
  const detected =
    commands === null
      ? []
      : filterDetectedLocalAcpCommands(commands, providerInstances, FIRST_CLASS_REGISTRY_AGENT_IDS);
  if (detected.length === 0) return null;

  return (
    <section className="grid gap-2" aria-labelledby="detected-local-acp-heading">
      <div>
        <h3 id="detected-local-acp-heading" className="text-sm font-medium text-foreground">
          {gt`Detected on this server`}
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          <T>Selecting a command only fills in the fields below.</T>
        </p>
      </div>
      <div className="rounded-lg border border-border/70">
        <ScrollArea scrollFade className="max-h-40">
          <div className="grid">
            {detected.map((command) => (
              <button
                key={`${command.source}:${command.id}`}
                type="button"
                className="flex min-w-0 items-center gap-3 border-b border-border/60 px-3 py-2 text-left last:border-b-0 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onSelect(command)}
              >
                <ProviderInstanceIcon
                  driverKind={ProviderDriverKind.make("acpRegistry")}
                  displayName={command.label}
                  acpRegistryAgentId={command.id}
                  acpRegistryIconUrl={command.icon}
                  iconClassName="size-6 rounded-md text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {command.label}
                </span>
                <code
                  className="min-w-0 max-w-[60%] truncate text-2xs text-muted-foreground"
                  dir="ltr"
                >
                  {[command.command, ...command.args].join(" ")}
                </code>
              </button>
            ))}
          </div>
        </ScrollArea>
      </div>
    </section>
  );
}
