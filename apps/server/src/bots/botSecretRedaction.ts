import {
  makeBotSecretRedactor,
  type BotSecretRedactor,
  type BotSecretValue,
} from "./botSecretEnvironment.ts";

// Process-wide on purpose: provider event logs and session pumps sit outside the bot layers, and
// every one of them must hide the same values. Values stay known after access ends, because output a
// process already wrote can still arrive.
const known = new Map<string, string>();
let current: BotSecretRedactor = makeBotSecretRedactor([]);

/** Starts hiding these values everywhere T3 keeps or shows provider output. */
export const rememberBotSecrets = (
  secrets: ReadonlyArray<Pick<BotSecretValue, "keyName" | "value">>,
) => {
  let added = false;
  for (const secret of secrets) {
    if (known.get(secret.value) === secret.keyName) continue;
    known.set(secret.value, secret.keyName);
    added = true;
  }
  if (added) {
    current = makeBotSecretRedactor([...known].map(([value, keyName]) => ({ keyName, value })));
  }
};

/** The redactor for every bot secret loaded so far. */
export const botSecretRedactor = (): BotSecretRedactor => current;

/** Live command output is cut into chunks; this many commands may hold back a partial value. */
const MAX_HELD_OUTPUTS = 256;
const outputTails = new Map<string, string>();

/** A live output chunk, redacted, with a tail that could start a value held for the next chunk. */
export const redactBotSecretChunk = (key: string, chunk: string) => {
  if (current.empty) return chunk;
  const text = current.redactText(`${outputTails.get(key) ?? ""}${chunk}`);
  const tail = current.partialTail(text);
  outputTails.delete(key);
  if (tail > 0) {
    outputTails.set(key, text.slice(text.length - tail));
    if (outputTails.size > MAX_HELD_OUTPUTS) outputTails.delete(outputTails.keys().next().value!);
  }
  return text.slice(0, text.length - tail);
};

/** Drops a finished command's held tail; its final output arrives whole, and redacted, later. */
export const endBotSecretChunks = (key: string) => {
  outputTails.delete(key);
};
