import type { ContextMenuItem, ForkBotsListResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export type ForkBotMenuId =
  | "bot"
  | "bot:none"
  | "bot:make"
  | `bot:set:${string}`
  | "bot-threads"
  | `bot-thread:${string}`;

/** The Claude Code skill that turns a thread into a bot, sent like the composer's `/q`. */
export const FORK_MAKE_BOT_PROMPT = "/make-bot";

export interface ForkBotMenuState {
  readonly current: string | null;
  /** Null until the environment answers, or when it cannot list bots. */
  readonly list: ForkBotsListResult | null;
  /** The open threads this bot thread owns, newest first. */
  readonly owned?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export function forkBotMenuItems(
  state: ForkBotMenuState | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ForkBotMenuId>> {
  if (state === undefined) return [];
  const bots = state.list?.bots ?? [];
  const hint =
    state.list === null
      ? resolve(msg("Loading bots…"))
      : state.list.directory === null
        ? resolve(msg("Set a bots directory in Settings"))
        : undefined;
  return [
    {
      id: "bot",
      label: resolve(msg({ context: "submenu: the standing job a thread runs" })`Bot`),
      icon: "bot",
      ...(hint === undefined
        ? {
            children:
              state.current === null
                ? [
                    ...bots.map((bot) => ({ id: `bot:set:${bot.id}` as const, label: bot.name })),
                    {
                      id: "bot:make" as const,
                      label: resolve(msg("Make this thread a bot…")),
                      separatorBefore: bots.length > 0,
                    },
                  ]
                : // A bot thread names its bot but offers only No bot: one stray click on a
                  // same-named row once moved a live bot onto another bot's brief.
                  [
                    {
                      id: `bot:set:${state.current}` as const,
                      label: bots.find((bot) => bot.id === state.current)?.name ?? state.current,
                      checked: true,
                      disabled: true,
                    },
                    {
                      id: "bot:none" as const,
                      label: resolve(msg("No bot")),
                      separatorBefore: true,
                    },
                  ],
          }
        : { disabled: true, detail: hint }),
    },
    ...(state.owned && state.owned.length > 0
      ? [
          {
            id: "bot-threads" as const,
            label: resolve(msg({ context: "submenu: the threads a bot owns" })`Threads`),
            icon: "message-square",
            children: state.owned.map((thread) => ({
              id: `bot-thread:${thread.id}` as const,
              label: thread.title,
            })),
          },
        ]
      : []),
  ];
}

export type ForkBotMenuAction =
  | { readonly kind: "set"; readonly botId: string | null }
  | { readonly kind: "make" }
  /** Opens a thread this bot owns. */
  | { readonly kind: "open"; readonly threadId: string }
  /** A pick that would move a bot thread to another bot; it does nothing. */
  | { readonly kind: "ignore" };

/** What a Bot submenu id does on a thread with `current` bot, or undefined for any other id. */
export function forkBotMenuAction(
  id: string,
  current: string | null | undefined,
): ForkBotMenuAction | undefined {
  if (id === "bot:make") return { kind: "make" };
  if (id.startsWith("bot-thread:"))
    return { kind: "open", threadId: id.slice("bot-thread:".length) };
  if (id === "bot:none") return { kind: "set", botId: null };
  if (!id.startsWith("bot:set:")) return undefined;
  // A bot thread only clears its bot; moving it to another takes No bot, then the new one.
  return current ? { kind: "ignore" } : { kind: "set", botId: id.slice("bot:set:".length) };
}
