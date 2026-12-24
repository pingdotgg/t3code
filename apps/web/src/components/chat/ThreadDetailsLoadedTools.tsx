import { useAtomValue } from "@effect/atom-react";
import type { AgentToolsList } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { BotIcon, ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { McpServerIcon } from "../McpServerIcon";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SkillChipIcon } from "./SkillInlineText";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { resolveThreadUsedProviderIds, type ThreadToolSubagent } from "./threadToolProviders";

const DEFAULT_OPEN_LIMIT = 8;

function ProviderIcon(props: {
  readonly instanceId: ProviderInstanceId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const entry = props.entries.find((candidate) => candidate.instanceId === props.instanceId);
  if (entry === undefined) {
    return (
      <span role="img" aria-label={props.instanceId} className="inline-flex shrink-0 items-center">
        <BotIcon aria-hidden className="size-3.5 text-muted-foreground" />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={entry.displayName}
      data-provider-instance-id={entry.instanceId}
      className="inline-flex shrink-0 items-center"
    >
      <ProviderInstanceIcon
        driverKind={entry.driverKind}
        displayName={entry.displayName}
        accentColor={entry.accentColor}
        acpRegistryAgentId={entry.acpRegistryAgentId}
        acpRegistryIconUrl={entry.acpRegistryIconUrl}
        size="compact"
        iconClassName="size-3.5"
      />
    </span>
  );
}

function ProviderRowIcon(props: {
  readonly instanceId: ProviderInstanceId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const entry = props.entries.find((candidate) => candidate.instanceId === props.instanceId);
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground"
    >
      {entry ? (
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryAgentId={entry.acpRegistryAgentId}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          iconClassName="size-4"
        />
      ) : (
        <BotIcon className="size-4" />
      )}
    </span>
  );
}

function ProviderIcons(props: {
  readonly ids: ReadonlyArray<ProviderInstanceId>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const ids = [...new Set(props.ids)];
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {ids.map((id) => (
        <ProviderIcon key={id} instanceId={id} entries={props.entries} />
      ))}
    </span>
  );
}

function loadedSkills(list: AgentToolsList | null) {
  return list?.skills.filter((skill) => skill.enabled) ?? [];
}

function loadedMcpServers(list: AgentToolsList | null) {
  return list?.mcpServers.filter((server) => server.enabled) ?? [];
}

function isHttpServerSummary(summary: string) {
  return /^https?:\/\//i.test(summary.trim());
}

export function ThreadDetailsLoadedTools(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId | null;
  readonly subagents?: ReadonlyArray<ThreadToolSubagent> | undefined;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providerEntries = deriveProviderInstanceEntries(providers ?? EMPTY_SERVER_PROVIDERS);
  const [providerOpen, setProviderOpen] = useState<Readonly<Record<string, boolean>>>({});
  const [mcpOpen, setMcpOpen] = useState<boolean | null>(null);
  const skills = loadedSkills(query.data);
  const mcpServers = loadedMcpServers(query.data);
  const skillProviderIds = [...new Set(skills.flatMap((skill) => skill.providers))];
  const usedProviderIds = resolveThreadUsedProviderIds(
    props.providerInstanceId ?? null,
    props.subagents ?? [],
  );
  const visibleProviderIds =
    usedProviderIds.length > 0
      ? usedProviderIds.filter((id) => skillProviderIds.includes(id))
      : skillProviderIds;
  const skillGroups = visibleProviderIds.flatMap((providerInstanceId) => {
    const providerSkills = skills.filter((skill) => skill.providers.includes(providerInstanceId));
    if (providerSkills.length === 0) return [];
    const entry = providerEntries.find((candidate) => candidate.instanceId === providerInstanceId);
    return [
      {
        providerInstanceId,
        label: entry?.displayName ?? providerInstanceId,
        skills: providerSkills,
      },
    ];
  });
  const showMcp = mcpServers.length > 0;

  if (skillGroups.length === 0 && !showMcp) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-loaded-tools-heading"
      title={gt`Loaded skills and MCP servers`}
      showHeading={false}
      data-thread-details-loaded-tools
    >
      <div className="flex min-w-0 flex-col gap-1">
        {skillGroups.map((group) => (
          <Collapsible
            key={group.providerInstanceId}
            className="min-w-0"
            open={
              providerOpen[group.providerInstanceId] ?? group.skills.length <= DEFAULT_OPEN_LIMIT
            }
            onOpenChange={(open) =>
              setProviderOpen((current) => ({ ...current, [group.providerInstanceId]: open }))
            }
          >
            <CollapsibleTrigger
              render={<ThreadDetailsControl />}
              className="group/loaded-provider"
              data-thread-details-loaded-provider={group.providerInstanceId}
            >
              <ProviderRowIcon instanceId={group.providerInstanceId} entries={providerEntries} />
              <span className="truncate">{group.label}</span>
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-flex size-3.5 items-center justify-center text-muted-foreground"
                >
                  <SkillChipIcon />
                </span>
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {group.skills.length}
                </span>
                <span className="sr-only">{gt`Skills`}</span>
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                    "-rotate-90 transition-transform group-aria-expanded/loaded-provider:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/loaded-provider:rotate-90",
                  )}
                />
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <ul
                className="mx-px flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2.5 pt-0.5"
                data-thread-details-loaded-skills
              >
                {group.skills.map((skill) => (
                  <li
                    key={skill.name}
                    className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
                    >
                      <SkillChipIcon />
                    </span>
                    <ProviderIcons ids={skill.providers} entries={providerEntries} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs font-medium text-foreground/85">
                        {skill.name}
                      </span>
                      {skill.description ? (
                        <span className="truncate text-2xs/4 text-muted-foreground">
                          {skill.description}
                        </span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </CollapsiblePanel>
          </Collapsible>
        ))}
        {showMcp ? (
          <Collapsible
            className="min-w-0"
            open={mcpOpen ?? mcpServers.length <= DEFAULT_OPEN_LIMIT}
            onOpenChange={setMcpOpen}
          >
            <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/loaded-mcp">
              <span
                aria-hidden="true"
                className="inline-flex size-4 shrink-0 items-center justify-center"
              >
                <McpServerIcon icon={undefined} className="size-4" />
              </span>
              <span className="truncate">{gt`MCP servers`}</span>
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                  {mcpServers.length}
                </span>
                <ChevronDownIcon
                  aria-hidden
                  className={cn(
                    THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                    "-rotate-90 transition-transform group-aria-expanded/loaded-mcp:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/loaded-mcp:rotate-90",
                  )}
                />
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <ul
                className="mx-px flex max-h-60 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2.5 pt-0.5"
                data-thread-details-loaded-mcp
              >
                {mcpServers.map((server) => (
                  <li
                    key={server.name}
                    className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1"
                  >
                    <McpServerIcon
                      icon={undefined}
                      command={!isHttpServerSummary(server.summary)}
                      className="size-3.5"
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs font-medium text-foreground/85">
                        {server.name}
                      </span>
                      <span className="truncate text-2xs/4 text-muted-foreground">
                        {server.summary}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
