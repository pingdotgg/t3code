import { useAtomValue } from "@effect/atom-react";
import { botChatSubtitle, findThreadBot } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { threadListEnvironmentsAtom } from "../../state/presentation";

/** The bot whose chat a thread is, as its header shows it; null for an ordinary thread. */
export function useThreadBot(
  thread: { readonly environmentId: EnvironmentId; readonly botId: string | null } | null,
): {
  readonly name: string;
  readonly subtitle: string;
  /** The project its chats run in; null for an unfiled bot. */
  readonly projectId: ProjectId | null;
} | null {
  const bots = useAtomValue(threadListEnvironmentsAtom, (environments) => environments.bots);
  const chat = thread === null ? null : findThreadBot(bots, thread);
  return chat === null
    ? null
    : { name: chat.bot.name, subtitle: botChatSubtitle(bots, chat), projectId: chat.projectId };
}
