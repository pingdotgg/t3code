import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const MAX_LINE_LENGTH = 1_048_576; // UTF-16 code units
const MAX_CLOSE_DATA_BYTES = 1024;
const MAX_RETRY_MS = 300_000;
const encoder = new TextEncoder();

export type GitLabStreamFrame =
  | { readonly _tag: "Change" }
  | { readonly _tag: "Snapshot" }
  | { readonly _tag: "Close"; readonly reason: string }
  | { readonly _tag: "Id"; readonly id: string }
  | { readonly _tag: "Retry"; readonly millis: number };

export class GitLabStreamFrameError extends Schema.TaggedError<
  GitLabStreamFrameError,
  { readonly brand: unique symbol }
>()("GitLabStreamFrameError", {}) {
  override get message() {
    return "The GitLab event stream sent an oversized line.";
  }
}

function closeReason(data: string): string {
  if (encoder.encode(data).length > MAX_CLOSE_DATA_BYTES) return "";
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" &&
      value !== null &&
      "reason" in value &&
      typeof value.reason === "string"
      ? value.reason
      : "";
  } catch {
    return "";
  }
}

// A substring held across chunks must not keep a large discarded payload alive in V8.
const copyString = (value: string) => (" " + value).slice(1);

export const makeGitLabStreamDecoder = () => {
  let pending = "";
  let lineKind: "pending" | "field" | "closeData" | "discard" = "pending";
  let atStart = true;
  let skipLeadingLf = false;
  let event: "Change" | "Snapshot" | "Close" | undefined;
  let id: string | undefined;
  let closeData: string | undefined = "";
  let hasCloseData = false;
  const lineEnding = /[\r\n]/g;

  const readLine = (line: string, frames: Array<GitLabStreamFrame>) => {
    if (line === "") {
      if (id !== undefined) frames.push({ _tag: "Id", id });
      switch (event) {
        case "Change":
        case "Snapshot":
          frames.push({ _tag: event });
          break;
        case "Close":
          frames.push({
            _tag: "Close",
            reason: closeData === undefined ? "" : closeReason(closeData),
          });
          break;
      }
      event = undefined;
      id = undefined;
      closeData = "";
      hasCloseData = false;
      return;
    }

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field === "") return;
    const valueStart = colon + (line[colon + 1] === " " ? 2 : 1);
    const value = colon === -1 ? "" : line.slice(valueStart);
    switch (field) {
      case "event":
        event =
          value === ""
            ? undefined
            : value === "snapshot"
              ? "Snapshot"
              : value === "close"
                ? "Close"
                : "Change";
        break;
      case "id":
        if (!value.includes("\u0000")) id = value;
        break;
      case "retry":
        if (/^[0-9]+$/.test(value)) {
          frames.push({ _tag: "Retry", millis: Math.min(Number(value), MAX_RETRY_MS) });
        }
        break;
      case "data":
        if (event !== "Close" || closeData === undefined) break;
        if (closeData.length + value.length + Number(hasCloseData) > MAX_CLOSE_DATA_BYTES) {
          closeData = undefined;
        } else {
          closeData += (hasCloseData ? "\n" : "") + value;
          hasCloseData = true;
        }
        break;
    }
  };

  const readSegment = (text: string, from: number, to: number): boolean => {
    if (lineKind === "pending") {
      const prefix = pending + text.slice(from, Math.min(to, from + 5 - pending.length));
      if (prefix.length === 5) {
        lineKind =
          prefix !== "data:"
            ? "field"
            : event === "Close" && closeData !== undefined
              ? "closeData"
              : "discard";
      }
    }

    const length = pending.length + to - from;
    if (lineKind === "closeData" && length > MAX_CLOSE_DATA_BYTES + 6) {
      closeData = undefined;
      lineKind = "discard";
    }
    if (lineKind === "discard") {
      pending = "";
    } else {
      if (length > MAX_LINE_LENGTH) return false;
      pending += copyString(text.slice(from, to));
    }
    return true;
  };

  return {
    feed(chunk: string): Result.Result<ReadonlyArray<GitLabStreamFrame>, GitLabStreamFrameError> {
      if (chunk === "") return Result.succeed([]);
      let start = 0;
      if (atStart) {
        atStart = false;
        if (chunk.charCodeAt(0) === 0xfeff) start = 1;
      }
      if (skipLeadingLf) {
        skipLeadingLf = false;
        if (chunk[start] === "\n") start++;
      }

      const frames: Array<GitLabStreamFrame> = [];
      lineEnding.lastIndex = start;
      for (let match = lineEnding.exec(chunk); match !== null; match = lineEnding.exec(chunk)) {
        if (!readSegment(chunk, start, match.index))
          return Result.fail(new GitLabStreamFrameError());
        if (lineKind !== "discard") readLine(pending, frames);
        pending = "";
        lineKind = "pending";
        start = match.index + 1;
        if (match[0] === "\r") {
          if (start === chunk.length) skipLeadingLf = true;
          else if (chunk[start] === "\n") start++;
        }
        lineEnding.lastIndex = start;
      }
      if (!readSegment(chunk, start, chunk.length))
        return Result.fail(new GitLabStreamFrameError());
      return Result.succeed(frames);
    },
  };
};
