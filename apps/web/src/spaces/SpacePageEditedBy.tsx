import { useGT, useMessages, T, Var } from "gt-react";
import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import { spaceActorLabel, spaceLatestEdit } from "@t2code/client-runtime/spaces";
import { resolveProviderInstanceDisplayName } from "@t2code/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t2code/contracts";
import type { SpaceActor, SpacePageSummary } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { buildThreadRouteParams } from "~/threadRoutes";
import type { useSpacePageActivity } from "./agent/agentActivity";
import { useSpacesFeatures } from "./pageActions";

/** "2m ago", or the raw timestamp when it cannot be read. */
export function useRelativeText(isoDate: string): string {
  const relative = useRelativeTimeState(isoDate);
  if (relative.status !== "relative") return isoDate;
  return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
}

function EditedByAgent({
  environmentId,
  actor,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: Extract<SpaceActor, { kind: "agent" }>;
}) {
  const resolve = useMessages();
  const providers = useEnvironmentProviders();
  const threadRef =
    actor.threadId === undefined ? null : scopeThreadRef(environmentId, actor.threadId);
  const shell = useThreadShell(threadRef);
  const instanceId = shell
    ? (shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId)
    : null;
  const provider = instanceId
    ? providers.get(environmentId)?.find((entry) => entry.instanceId === instanceId)
    : undefined;
  const name = spaceActorLabel(
    actor,
    { providerName: provider ? resolveProviderInstanceDisplayName(provider) : undefined },
    resolve,
  );
  if (threadRef === null || shell === null) return name;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      className="underline-offset-2 hover:text-foreground hover:underline"
    >
      {name}
    </Link>
  );
}

/** Who saved the page as it is now, from the retained revisions; plain "Edited" when that is unknown. */
export function SpacePageEditedBy({
  environmentId,
  page,
}: {
  readonly environmentId: EnvironmentId;
  readonly page: Pick<SpacePageSummary, "id" | "updatedAt">;
}) {
  const gt = useGT();
  const enabled = useSpacesFeatures(environmentId).revisionActors === true;
  const result = useEnvironmentQueryData(
    enabled
      ? spacesEnvironment.pageRevisions({
          environmentId,
          input: { environmentId, pageId: page.id },
        })
      : null,
  );
  const edit = result === null ? null : spaceLatestEdit(result);
  const when = useRelativeText(page.updatedAt);
  const actor = edit?.actor ?? null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="text-xs text-muted-foreground max-sm:hidden" />}>
        {edit === null ? (
          <T>
            Edited<Var> </Var>
          </T>
        ) : (
          <>
            {actor === null ? (
              <T>Edited</T>
            ) : actor.kind === "user" ? (
              gt`Edited by you`
            ) : (
              <>
                <T>Edited by</T> <EditedByAgent environmentId={environmentId} actor={actor} />
              </>
            )}
            {" · "}
          </>
        )}
        {when}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{new Date(page.updatedAt).toLocaleString()}</TooltipPopup>
    </Tooltip>
  );
}

/** Blocks agents changed since this device last looked, with a way to dismiss the highlight. */
export function SpacePageAgentChanges({
  activity,
}: {
  readonly activity: Pick<ReturnType<typeof useSpacePageActivity>, "changed" | "many" | "dismiss">;
}) {
  const gt = useGT();
  const count = activity.changed.size;
  if (count === 0 && !activity.many) return null;
  return (
    <span role="group" aria-label={gt`Changes by agents`} className="flex items-center gap-0.5">
      <span className="text-xs text-muted-foreground">
        {activity.many ? gt`Changed by agents` : gt`${{ count: String(count) }} changed by agents`}
      </span>
      <Button variant="ghost" size="xs" onClick={activity.dismiss}>
        <T>Clear</T>
      </Button>
    </span>
  );
}
