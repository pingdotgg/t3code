/**
 * A continuation on another account because the last one ran out. Agents otherwise read a limit
 * stop as a reason to stop delegating or wait for the reset. The prompt comes first so a skill
 * invocation in it stays the message's first word.
 */
export const accountSwitchContinuation = (
  prompt: string,
  options?: { readonly modelChanged?: boolean },
) =>
  options?.modelChanged === true
    ? `${prompt}\n\nYour previous provider hit its usage limit, so this chat moved to another model with room. Subagents and new chats are also routed to providers with room, so keep working and delegating as usual.`
    : `${prompt}\n\nYour previous account hit its usage limit, so this chat moved to another account with room. Subagents and new chats are also routed to accounts with room, so keep working and delegating as usual.`;

/** A limit resetting sooner than this is waited out on the same provider rather than leaving it. */
export const CROSS_PROVIDER_FALLBACK_MIN_WAIT_MS = 30 * 60_000;
