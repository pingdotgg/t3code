import * as Schema from "effect/Schema";

/** Who wrote a message hit: the user, the thread's own agent, or another agent or bot that sent it in. */
export const ForkThreadSearchAuthor = Schema.Literals(["user", "agent", "bot-sent"]);
export type ForkThreadSearchAuthor = typeof ForkThreadSearchAuthor.Type;

/** A message hit's role, or `picker` for the user's answer to an agent's structured question. */
export const ForkThreadSearchMessageSource = Schema.Literals(["user", "assistant", "picker"]);
export type ForkThreadSearchMessageSource = typeof ForkThreadSearchMessageSource.Type;

export const ForkThreadSearchSource = Schema.Literals(["title", "user", "assistant", "picker"]);
