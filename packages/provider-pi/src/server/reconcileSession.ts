export type PiRecoveryClassification = {
  readonly kind: "not_found" | "completed" | "incomplete" | "ambiguous";
  readonly missingTools: ReadonlyArray<string>;
};

type Entry = Record<string, unknown> & { id: string; parentId: string | null };

const result = (
  kind: PiRecoveryClassification["kind"],
  missingTools: string[] = [],
): PiRecoveryClassification => ({ kind, missingTools });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function messageText(message: unknown): string | null {
  if (!isRecord(message)) return null;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;
  let text = "";
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return null;
    text += part.text;
  }
  return text;
}

/** Classify whether a Pi session contains a complete or recoverable prompt after a captured head. */
export function classifyPiRecoverySession(
  contents: string,
  observedHead: string | null,
  prompt: string,
  startedAtMs: number,
): PiRecoveryClassification {
  if (observedHead === "" || !Number.isFinite(startedAtMs)) return result("ambiguous");

  const entries: Entry[] = [];
  const ids = new Map<string, Entry>();
  let headerSeen = false;
  for (const line of contents.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return result("ambiguous");
    }
    if (!isRecord(parsed)) return result("ambiguous");
    if (!headerSeen) {
      if (parsed.type !== "session" || typeof parsed.id !== "string" || parsed.id.length === 0)
        return result("ambiguous");
      headerSeen = true;
      continue;
    }
    if (
      typeof parsed.id !== "string" ||
      parsed.id.length === 0 ||
      (parsed.parentId !== null && typeof parsed.parentId !== "string") ||
      typeof parsed.type !== "string" ||
      timestampMs(parsed.timestamp) === null ||
      (parsed.type === "message" &&
        (!isRecord(parsed.message) || typeof parsed.message.role !== "string")) ||
      ids.has(parsed.id)
    )
      return result("ambiguous");
    const entry = parsed as Entry;
    ids.set(entry.id, entry);
    entries.push(entry);
  }
  if (!headerSeen) return result("ambiguous");
  if (observedHead === null && entries.length === 0) return result("not_found");
  if (entries.length === 0 || (observedHead !== null && !ids.has(observedHead)))
    return result("ambiguous");

  const ancestry: Entry[] = [];
  const visited = new Set<string>();
  let current: Entry | undefined = entries.at(-1);
  while (current !== undefined) {
    if (visited.has(current.id)) return result("ambiguous");
    visited.add(current.id);
    ancestry.push(current);
    if (current.id === observedHead) break;
    if (current.parentId === null) {
      if (observedHead !== null) return result("ambiguous");
      break;
    }
    current = ids.get(current.parentId);
    if (current === undefined) return result("ambiguous");
  }
  if (observedHead === null) {
    if (ancestry.length !== entries.length) return result("ambiguous");
  } else if (ancestry.at(-1)?.id !== observedHead) return result("ambiguous");
  // The file is append-only: anything written after the head must lie on the head's ancestry.
  const headIndex = entries.findIndex((entry) => entry.id === observedHead);
  const chain = new Set(ancestry.map((entry) => entry.id));
  if (entries.slice(headIndex + 1).some((entry) => !chain.has(entry.id)))
    return result("ambiguous");
  ancestry.reverse();
  const afterHead = ancestry.slice(observedHead === null ? 0 : 1);

  const candidates: number[] = [];
  for (let index = 0; index < afterHead.length; index += 1) {
    const entry = afterHead[index]!;
    if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
      const text = messageText(entry.message);
      if (text === null) return result("ambiguous");
      const timestamp = timestampMs(entry.timestamp)!;
      if (text === prompt) {
        // An identical prompt stamped before the attempt is an earlier send, however old.
        if (timestamp < startedAtMs) return result("ambiguous");
        candidates.push(index);
      } else if (timestamp >= startedAtMs - 5_000) {
        return result("ambiguous");
      }
    }
  }
  if (candidates.length > 1) return result("ambiguous");
  if (candidates.length === 0) {
    return afterHead.some(
      (entry) => entry.type === "message" && timestampMs(entry.timestamp)! >= startedAtMs - 5_000,
    )
      ? result("ambiguous")
      : result("not_found");
  }

  const missing = new Map<string, string>();
  const resolved = new Set<string>();
  let finalAssistant = false;
  for (const entry of afterHead.slice(candidates[0]!)) {
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role === "assistant") {
      if (!Array.isArray(message.content)) return result("ambiguous");
      let hasText = false;
      for (const part of message.content) {
        if (
          isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim().length > 0
        )
          hasText = true;
        if (!isRecord(part) || part.type !== "toolCall") continue;
        if (
          typeof part.id !== "string" ||
          part.id.length === 0 ||
          typeof part.name !== "string" ||
          missing.has(part.id) ||
          resolved.has(part.id)
        )
          return result("ambiguous");
        missing.set(part.id, `${part.name || "tool"} (${part.id})`);
      }
      finalAssistant = message.stopReason === "stop" && hasText;
    } else if (message.role === "toolResult") {
      if (
        typeof message.toolCallId !== "string" ||
        message.toolCallId.length === 0 ||
        !missing.has(message.toolCallId)
      )
        return result("ambiguous");
      missing.delete(message.toolCallId);
      resolved.add(message.toolCallId);
      finalAssistant = false;
    } else if (message.role === "user" && entry !== afterHead[candidates[0]!]) {
      return result("ambiguous");
    }
  }
  const missingTools = [...missing.values()];
  return finalAssistant && missing.size === 0
    ? result("completed")
    : result("incomplete", missingTools);
}
