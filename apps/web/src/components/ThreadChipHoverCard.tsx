import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import * as Atom from "effect/reactivity/Atom";
import { CircleAlertIcon, GitBranchIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { useQuietThreadShell, type useProject } from "~/state/entities";
import { EMPTY_SERVER_PROVIDERS, providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadHoverCard } from "./ThreadHoverCard";
import { ThreadPullRequestsMiniList } from "./ThreadStatusIndicators";
import { MiddleTruncate } from "./ui/middle-truncate";

type ChipProject = NonNullable<ReturnType<typeof useProject>>;

const EMPTY_PROVIDERS_ATOM = Atom.make(EMPTY_SERVER_PROVIDERS).pipe(
  Atom.withLabel("web-thread-chip-hover-card-empty-providers"),
);
const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

export function ThreadChipHoverCard(props: {
  threadRef: ScopedThreadRef;
  title: string;
  project: ChipProject | null;
  iconFallbacks: ReadonlyArray<ChipProject>;
  unreadable: boolean;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(props.threadRef);
  const settings = useAtomValue(
    shell ? serverEnvironment.settingsValueAtom(shell.environmentId) : noEnvironmentSettingsAtom,
  );
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(
    shell?.environmentId ?? null,
  );
  const instanceId = shell
    ? (shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId)
    : null;
  const provider = useAtomValue(
    shell && instanceId
      ? providersIgnoringCheckedAtAtom(shell.environmentId)
      : EMPTY_PROVIDERS_ATOM,
    (providers) =>
      instanceId ? (providers.find((entry) => entry.instanceId === instanceId) ?? null) : null,
  );
  const providerEntry = provider
    ? (settings
        ? brandProviderInstanceEntries(deriveProviderInstanceEntries([provider]), settings)
        : deriveProviderInstanceEntries([provider])
      )[0]
    : undefined;
  const model = shell
    ? provider?.models.find((entry) => entry.slug === shell.modelSelection.model)
    : undefined;
  const modelLabel = model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : shell?.modelSelection.model.trim();
  return (
    <ThreadHoverCard
      title={props.title}
      footer={
        supportsMultiplePullRequests &&
        shell &&
        shell.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
          <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
            <ThreadPullRequestsMiniList
              environmentId={shell.environmentId}
              projectId={shell.projectId}
              pullRequests={shell.pullRequests}
            />
          </div>
        ) : null
      }
    >
      {props.project ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProjectFavicon
            project={props.project}
            fallbackProjects={props.iconFallbacks}
            className="size-3 shrink-0"
          />
          <div
            className="min-w-0 truncate text-foreground/75"
            dir={textDirection(props.project.title)}
          >
            {props.project.title}
          </div>
        </div>
      ) : null}
      {shell?.branch ? (
        <div className="flex min-w-0 items-center gap-2">
          <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={shell.branch} className="flex" />
        </div>
      ) : null}
      {provider && modelLabel ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={providerEntry?.displayName ?? resolveProviderInstanceDisplayName(provider)}
            accentColor={providerEntry?.accentColor}
            acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
            acpRegistryIconUrl={
              providerEntry !== undefined ? providerEntry.acpRegistryIconUrl : provider.iconUrl
            }
            iconClassName="size-3 shrink-0 opacity-60"
          />
          <div className="min-w-0 truncate text-foreground/75">{modelLabel}</div>
        </div>
      ) : null}
      {props.unreadable ? (
        <div className="flex min-w-0 items-start gap-2 text-warning">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
          <div className="min-w-0 flex-1 wrap-break-word">
            {gt`On another machine, so this machine's agent can't read it. Remove it or switch back to send.`}
          </div>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
