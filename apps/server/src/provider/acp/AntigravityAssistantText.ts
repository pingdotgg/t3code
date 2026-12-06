const delegatedTaskHeader = "Delegated task node:delegated-task:";
const delegatedTasksHeader = "Delegated tasks node:delegated-task:";
const requestTag = /<USER_REQUEST(?:[ \t]+(?:sender|timestamp)="[^"\r\n]*")*[ \t]*>/iy;
const requestWrappers = [
  ["USER_REQUEST"],
  ["USER_REQUEST", ":"],
  ["USER_REQUEST", "<USER_REQUEST>"],
  ["USER_REQUEST", ":", "<USER_REQUEST>"],
  ["<USER_REQUEST>"],
];
const timestampEnvelope = ["<ADDITIONAL_METADATA>", "The current local time is:"];
const echoSignatures = [
  ...requestWrappers.map((wrapper) => [...wrapper, delegatedTaskHeader]),
  ...requestWrappers.map((wrapper) => [...wrapper, delegatedTasksHeader]),
  ["User message:", delegatedTaskHeader],
  ["User message:", delegatedTasksHeader],
  ...requestWrappers.map((wrapper) => [...wrapper, ...timestampEnvelope]),
  ["</USER_REQUEST>", ...timestampEnvelope],
  timestampEnvelope,
  [delegatedTaskHeader],
  [delegatedTasksHeader],
];
const danglingRequestWrapper =
  /^(?:USER_REQUEST[ \t]*:?[ \t\r\n]*)?<USER_REQUEST(?:[ \t]+(?:sender|timestamp)="[^"\r\n]*")*[ \t]*>[ \t\r\n]*$/i;

function matchEchoSignature(
  text: string,
  start: number,
  signature: ReadonlyArray<string>,
): "match" | "partial" | "different" {
  let cursor = start;
  for (const token of signature) {
    while (cursor < text.length && /[ \t\r\n]/.test(text[cursor]!)) cursor++;
    if (token === "<USER_REQUEST>") {
      requestTag.lastIndex = cursor;
      if (requestTag.test(text)) {
        cursor = requestTag.lastIndex;
        continue;
      }
      const remainder = text.slice(cursor);
      if (/^<USER_REQUEST[ \t]+[^>\r\n]*$/i.test(remainder)) return "partial";
    }
    const sample = text.slice(cursor, cursor + token.length).toLowerCase();
    const expected = token.toLowerCase();
    if (sample !== expected) {
      return expected.startsWith(sample) ? "partial" : "different";
    }
    cursor += token.length;
  }
  return "match";
}

export function projectAntigravityAssistantText(text: string, completed: boolean): string {
  let openFence: string | undefined;
  for (const match of text.matchAll(/^(?: {0,3}(`{3,}|~{3,})([^\r\n]*)| {0,3}[U<D])/gim)) {
    const [, fence, fenceTail] = match;
    if (fence !== undefined) {
      if (openFence === undefined && (fence[0] === "~" || !fenceTail?.includes("`"))) {
        openFence = fence;
      } else if (
        openFence !== undefined &&
        fence[0] === openFence[0] &&
        fence.length >= openFence.length &&
        !fenceTail?.trim()
      ) {
        openFence = undefined;
      }
      continue;
    }
    if (openFence !== undefined) continue;

    if (danglingRequestWrapper.test(text.slice(match.index).trimStart())) {
      return text.slice(0, match.index).trimEnd();
    }
    // ACP streams cumulative snapshots. Hold a possible wrapper until it matches or diverges.
    if (
      echoSignatures.some((signature) => {
        const state = matchEchoSignature(text, match.index, signature);
        return state === "match" || (state === "partial" && !completed);
      })
    ) {
      return text.slice(0, match.index).trimEnd();
    }
  }
  return text;
}
