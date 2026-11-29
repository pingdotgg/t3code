import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { botsEnvironment } from "../../state/bots";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useUiStateStore } from "../../uiStateStore";
import { toastManager } from "../ui/toast";
import { HATCH_BOT_DEFAULTS, resolveHatchBot } from "./botUiHelpers";

/**
 * Ensures the `@hatch` bot (including restoring if archived) and its main conversation
 * thread exist, switches the sidebar into Bot Mode, and navigates directly to `/bots/$botId`.
 */
export function useHatchBotAction() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const setSidebarMode = useUiStateStore((store) => store.setSidebarMode);
  const allProjects = useProjects();
  const fetchAllBots = useAtomQueryRunner(botsEnvironment.list, {
    reportFailure: false,
    refresh: true,
  });
  const createBot = useAtomCommand(botsEnvironment.create, { reportFailure: false });
  const restoreBot = useAtomCommand(botsEnvironment.restore, { reportFailure: false });
  const ensureMainThread = useAtomCommand(botsEnvironment.ensureMainThread, {
    reportFailure: false,
  });
  const [isHatching, setIsHatching] = useState(false);

  const hatchBot = async (environmentId: EnvironmentId) => {
    if (isHatching) return;
    setIsHatching(true);

    const listResult = await fetchAllBots({
      environmentId,
      input: { includeArchived: true },
    });
    const allBots = listResult._tag === "Success" ? listResult.value.bots : [];
    const existing = resolveHatchBot(allBots);
    let targetBotId = existing?.id ?? null;

    if (existing !== null && existing.archivedAt !== null) {
      const restored = await restoreBot({ environmentId, input: { botId: existing.id } });
      if (restored._tag === "Failure") {
        setIsHatching(false);
        const failure = squashAtomCommandFailure(restored);
        toastManager.add({
          type: "error",
          title: gt("Failed to restore Hatch"),
          description: failure instanceof Error ? failure.message : gt("Could not restore Hatch."),
        });
        return;
      }
    }

    if (targetBotId === null) {
      const created = await createBot({
        environmentId,
        input: {
          name: HATCH_BOT_DEFAULTS.name,
          handle: HATCH_BOT_DEFAULTS.handle,
          title: messages(HATCH_BOT_DEFAULTS.title),
          description: messages(HATCH_BOT_DEFAULTS.description),
          rolePrompt: HATCH_BOT_DEFAULTS.rolePrompt,
          avatar: HATCH_BOT_DEFAULTS.avatar,
          canCreateBots: HATCH_BOT_DEFAULTS.canCreateBots,
          template: HATCH_BOT_DEFAULTS.template,
        },
      });
      if (created._tag === "Success") {
        targetBotId = created.value.bot.id;
      } else {
        // Handle race where `@hatch` was created concurrently on the server.
        const retryList = await fetchAllBots({
          environmentId,
          input: { includeArchived: true },
        });
        const raced = retryList._tag === "Success" ? resolveHatchBot(retryList.value.bots) : null;
        if (raced !== null) {
          if (raced.archivedAt !== null) {
            await restoreBot({ environmentId, input: { botId: raced.id } });
          }
          targetBotId = raced.id;
        } else {
          setIsHatching(false);
          const failure = squashAtomCommandFailure(created);
          toastManager.add({
            type: "error",
            title: gt("Failed to open Hatch"),
            description: failure instanceof Error ? failure.message : gt("Could not create Hatch."),
          });
          return;
        }
      }
    }

    const defaultProjectId =
      existing?.assignedProjectIds[0] ??
      allProjects.find((project) => project.environmentId === environmentId)?.id;
    const ensured =
      defaultProjectId !== undefined
        ? await ensureMainThread({
            environmentId,
            input: { botId: targetBotId, projectId: defaultProjectId },
          })
        : null;
    setIsHatching(false);

    if (ensured !== null && ensured._tag === "Failure") {
      const failure = squashAtomCommandFailure(ensured);
      toastManager.add({
        type: "error",
        title: gt("Failed to start Hatch thread"),
        description:
          failure instanceof Error ? failure.message : gt("Could not ensure main thread."),
      });
    }

    setSidebarMode("bots");
    void navigate({
      to: "/bots/$botId",
      params: { botId: targetBotId },
      search: {
        env: environmentId,
        ...(ensured !== null && ensured._tag === "Success"
          ? { thread: ensured.value.threadId }
          : {}),
      },
    });
  };

  return { hatchBot, isHatching };
}
