import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import {
  resolveSpaceAskTarget,
  spaceRowRunErrorMessage,
  type SpaceAskTarget,
} from "@t2code/client-runtime/spaces";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceDataSourceId, SpacePageId, SpacePropertyId } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import {
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
} from "~/state/entities";
import { spacesEnvironment } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useSpaceTargetLabel } from "../../agent/askTargetLabel";
import { SpaceAskAgentSessionField } from "../../agent/SpaceAskAgentSessionField";
import { useSpaceRowRunTargetMemory } from "./rowRunTargetStorage";

/**
 * The prompt, the session it goes to, and Run. It mounts when the popover opens, so each open
 * has its own request id: a retry after a failure repeats the same run, a new open is a new one.
 */
export function RowAgentRunPanel({
  environmentId,
  dataSourceId,
  rowId,
  propertyId,
  label,
  prompt,
  canRun,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly dataSourceId: SpaceDataSourceId;
  readonly rowId: SpacePageId;
  readonly propertyId: SpacePropertyId;
  readonly label: string;
  readonly prompt: string;
  readonly canRun: boolean;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const run = useAtomCommand(spacesEnvironment.runRowAgent, { reportFailure: false });
  const { remembered, remember } = useSpaceRowRunTargetMemory();
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const shellsLoaded = useAllEnvironmentShellsBootstrapped();
  const [requestId] = useState(randomUUID);
  const [picked, setPicked] = useState<SpaceAskTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const session =
    picked ??
    (shellsLoaded
      ? resolveSpaceAskTarget({ remembered, shells, projects, environmentId })
      : (remembered[environmentId] ?? null));
  const sessionLabel = useSpaceTargetLabel(environmentId, session);

  const send = async () => {
    if (!canRun || busy || session === null) return;
    setBusy(true);
    setError(null);
    const result = await run({
      environmentId,
      input: {
        environmentId,
        requestId,
        dataSourceId,
        pageId: rowId,
        propertyId,
        target: session,
        creationSource: "web",
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      remember(environmentId, session);
      const { threadId } = result.value;
      toastManager.add({
        type: "success",
        title: gt`Started ${{ label }}`,
        actionProps: {
          children: gt`Open session`,
          onClick: () =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams({ environmentId, threadId }),
            }),
        },
      });
      onDone();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(spaceRowRunErrorMessage(squashAtomCommandFailure(result), resolve));
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <span className="truncate font-medium">{label}</span>
      <p className="line-clamp-3 whitespace-pre-wrap break-words text-muted-foreground">{prompt}</p>
      <SpaceAskAgentSessionField
        environmentId={environmentId}
        label={sessionLabel ?? gt`Add a project to start a session`}
        onPick={setPicked}
      />
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={!canRun || busy || session === null}
          onClick={() => void send()}
        >
          <T>Run</T>
        </Button>
      </div>
    </div>
  );
}
