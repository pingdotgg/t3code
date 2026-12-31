import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  GitRefName,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { SakubanPrepareLaunchResult, SakubanRunScope } from "@t3tools/contracts/sakuban";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import { getMessages, part, plural, useGT } from "gt-react";
import { useRef, useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject } from "~/state/entities";
import { sakubanEnvironment } from "~/state/sakuban";
import { environmentServerConfigsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

export interface UseSakubanLaunchInput {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
}

export interface SakubanLaunchRequest {
  readonly sectionRef: string;
  readonly scope: SakubanRunScope;
  readonly models: ReadonlyArray<ModelSelection>;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly expectedRevision?: string | undefined;
  readonly onRevisionMismatch?: (() => void) | undefined;
}

export interface SakubanLaunchResult {
  readonly createdThreadIds: ReadonlyArray<ThreadId>;
  readonly failedCount: number;
  readonly prepared: SakubanPrepareLaunchResult | null;
}

export function useSakubanLaunch(input: UseSakubanLaunchInput) {
  const gt = useGT();
  const { environmentId, projectId } = input;
  const prepareLaunchCmd = useAtomCommand(sakubanEnvironment.prepareLaunch);
  const launchThreadCmd = useAtomCommand(sakubanEnvironment.launchThread);
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);

  const launch = async (request: SakubanLaunchRequest): Promise<SakubanLaunchResult> => {
    if (
      launchingRef.current ||
      environmentId === null ||
      projectId === null ||
      request.models.length === 0
    ) {
      return { createdThreadIds: [], failedCount: 0, prepared: null };
    }

    launchingRef.current = true;
    setLaunching(true);
    const preparedResult = await prepareLaunchCmd({
      environmentId,
      input: {
        projectId,
        sectionRef: TrimmedNonEmptyString.make(request.sectionRef),
        scope: request.scope,
        ...(request.expectedRevision
          ? { expectedRevision: TrimmedNonEmptyString.make(request.expectedRevision) }
          : {}),
      },
    });

    if (preparedResult._tag === "Failure") {
      launchingRef.current = false;
      setLaunching(false);
      const failure = Cause.squash(preparedResult.cause);
      const isRevisionMismatch =
        typeof failure === "object" &&
        failure !== null &&
        "code" in failure &&
        failure.code === "revision_mismatch";
      if (isRevisionMismatch) {
        request.onRevisionMismatch?.();
        toastManager.add({
          title: gt`Spec changed since preview`,
          description: gt`Refreshed the latest spec. Review the updated section and start again.`,
          type: "warning",
        });
      } else if (!isAtomCommandInterrupted(preparedResult)) {
        toastManager.add({
          title: gt`Failed to start spec run`,
          description: atomCommandFailureMessage(preparedResult, await getMessages()),
          type: "error",
        });
      }
      return { createdThreadIds: [], failedCount: request.models.length, prepared: null };
    }

    const prepared = preparedResult.value;
    if (prepared.baseRef === null && request.models.length > 1) {
      launchingRef.current = false;
      setLaunching(false);
      toastManager.add({
        title: gt`Multiple models need Git`,
        description: gt`Initialize Git with at least one commit to run multiple models in isolated worktrees.`,
        type: "warning",
      });
      return { createdThreadIds: [], failedCount: request.models.length, prepared };
    }
    const workspaceStrategy =
      prepared.baseRef !== null
        ? {
            type: "worktree" as const,
            baseRef: GitRefName.make(prepared.baseRef),
            startFromOrigin: false,
          }
        : { type: "root" as const };

    const specOrigin = {
      sectionRef: prepared.sectionRef,
      ...(prepared.sectionTitle
        ? { sectionTitle: TrimmedNonEmptyString.make(prepared.sectionTitle) }
        : {}),
      scope: prepared.scope,
      revision: prepared.revision,
      baseCommit: prepared.baseCommit,
    };

    const title = prepared.sectionTitle || prepared.sectionRef;
    const settings =
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings ??
      DEFAULT_SERVER_SETTINGS;
    const project = readProject({ environmentId, projectId });
    const runtimeMode =
      request.runtimeMode ??
      resolveProjectSettings(settings, projectId, project).settings.defaultRuntimeMode;
    const interactionMode = request.interactionMode ?? "default";

    const settled = await Promise.all(
      request.models.map((modelSelection) =>
        launchThreadCmd({
          environmentId,
          input: {
            commandId: CommandId.make(randomUUID()),
            projectId,
            title,
            modelSelection,
            runtimeMode,
            interactionMode,
            workspaceStrategy,
            specOrigin,
            initialMessage: {
              text: prepared.promptText,
              attachments: [],
            },
          },
        }),
      ),
    );

    launchingRef.current = false;
    setLaunching(false);

    const createdThreadIds: ThreadId[] = [];
    let failedCount = 0;
    for (const outcome of settled) {
      if (outcome._tag === "Success") {
        createdThreadIds.push(outcome.value.threadId);
      } else {
        failedCount += 1;
      }
    }

    if (createdThreadIds.length > 0) {
      const count = createdThreadIds.length;
      toastManager.add({
        title: gt`Started ${plural({ count }, { one: part`${{ count }} worktree`, other: part`${{ count }} worktrees` })}`,
        description:
          failedCount > 0 ? gt`${{ title }} (${{ failedCount }} failed to start)` : title,
        type: failedCount > 0 ? "warning" : "success",
      });
    } else if (failedCount > 0) {
      toastManager.add({
        title: gt`Failed to start spec run`,
        description: gt`Could not launch ${plural({ count: failedCount }, { one: part`${{ count: failedCount }} thread`, other: part`${{ count: failedCount }} threads` })}.`,
        type: "error",
      });
    }

    return { createdThreadIds, failedCount, prepared };
  };

  return {
    launch,
    launching,
  };
}
