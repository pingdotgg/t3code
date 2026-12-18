import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, SmartphoneIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useProject } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { useEnvironmentQueryData } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { useSidebarMobile } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

function PhoneDraftCard({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.draftHandoff === true,
  );
  const permitted = useAtomValue(serverEnvironment.takeDraftHandoff.permissionAtom(environmentId));
  const preview = useEnvironmentQueryData(
    supported && permitted
      ? serverEnvironment.draftHandoffLive({ environmentId, input: {} })
      : null,
  );
  const project = useProject(preview ? scopeProjectRef(environmentId, preview.projectId) : null);
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId), (providers) =>
    preview ? providers?.find((entry) => entry.instanceId === preview.instanceId) : null,
  );
  const take = useAtomCommand(serverEnvironment.takeDraftHandoff);
  const openDraft = useNewThreadHandler();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [busy, setBusy] = useState(false);
  if (!preview || !project || project.archivedAt != null) return null;

  const model = provider?.models.find((candidate) => candidate.slug === preview.model);
  const resolve = async (discard: boolean) => {
    if (busy) return;
    setBusy(true);
    const result = await take({ environmentId, input: { id: preview.id, discard } });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not update the phone draft` });
    } else if (!discard && result.value) {
      const phoneDraft = result.value;
      await openDraft(scopeProjectRef(environmentId, phoneDraft.projectId), {
        phoneDraft,
        branch: phoneDraft.branch,
        envMode: phoneDraft.envMode,
        worktreePath: null,
        startFromOrigin: phoneDraft.startFromOrigin,
      });
      if (isMobile) setOpenMobile(false);
    } else if (!discard) {
      toastManager.add({ type: "info", title: gt`This draft is no longer available.` });
    }
  };

  return (
    <div className="relative mb-2 overflow-hidden rounded-lg border border-primary/25 bg-primary/5">
      <button
        type="button"
        className="flex w-full min-w-0 flex-col gap-1 rounded-lg px-3 py-2 text-left text-sm hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
        disabled={busy}
        onClick={() => void resolve(false)}
      >
        <span className="flex w-full items-center gap-1.5 pr-5 font-medium text-primary">
          <SmartphoneIcon className="size-4 shrink-0" />
          <span className="truncate">{gt`Continue from phone`}</span>
          <ChevronRightIcon className="size-3.5 shrink-0" />
        </span>
        <span className="line-clamp-2 w-full wrap-anywhere" dir="auto">
          {preview.preview}
        </span>
        <span className="flex w-full items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate">
            {project.title} · {gt`Draft`}
          </span>
          <span className="flex max-w-1/2 items-center gap-1">
            {provider ? (
              <ProviderInstanceIcon
                driverKind={provider.driver}
                displayName={provider.displayName ?? provider.instanceId}
                size="compact"
              />
            ) : null}
            <span className="truncate">
              {model ? getTriggerDisplayModelName(model, provider?.driver) : preview.model}
            </span>
          </span>
        </span>
      </button>
      <button
        type="button"
        className="absolute top-1 right-1 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label={gt`Dismiss`}
        disabled={busy}
        onClick={() => void resolve(true)}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}

export function PhoneDraftHandoffs() {
  const environments = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  return environments.map((environmentId) => (
    <PhoneDraftCard key={environmentId} environmentId={environmentId} />
  ));
}
