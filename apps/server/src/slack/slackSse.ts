import { SlackError } from "@t3tools/contracts";
import * as Result from "effect/Result";

import type { SlackSseFrame } from "./SlackGateway.ts";

// UTF-16 code units, the unit of a JS string. Real events are a few KiB; these only stop a hostile or broken stream.
const MAX_LINE_LENGTH = 1_048_576;
const MAX_EVENT_DATA_LENGTH = 4_194_304;
// Keeps a `retry:` hint inside the reconnect loop's own backoff ceiling, so the delay stays a usable timer.
const MAX_RETRY_MS = 300_000;

const oversized = () =>
  new SlackError({ reason: "unavailable", message: "The Slack event stream sent oversized data." });

// Not Effect's Sse.decode: it fails the stream on `retry:` and hides the id of id-only frames, and resume needs both.
export const makeSlackSseDecoder = () => {
  let pending = "";
  let atStart = true;
  let skipLeadingLf = false;
  let eventType = "";
  let data = "";
  let idInBlock = false;
  let lastId = "";

  const readLine = (line: string, frames: Array<SlackSseFrame>): boolean => {
    if (line === "") {
      if (data !== "") {
        frames.push({
          _tag: "Event",
          event: eventType === "" ? "message" : eventType,
          data: data.slice(0, -1),
          id: lastId === "" ? undefined : lastId,
        });
      } else if (idInBlock) {
        frames.push({ _tag: "Id", id: lastId });
      }
      eventType = "";
      data = "";
      idInBlock = false;
      return true;
    }
    if (line.startsWith(":")) {
      frames.push({ _tag: "Keepalive" });
      return true;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        eventType = value;
        return true;
      case "data":
        if (data.length + value.length + 1 > MAX_EVENT_DATA_LENGTH) return false;
        data += `${value}\n`;
        return true;
      case "id":
        if (!value.includes("\u0000")) {
          lastId = value;
          idInBlock = true;
        }
        return true;
      case "retry":
        if (/^\d+$/.test(value)) {
          frames.push({ _tag: "Retry", millis: Math.min(Number(value), MAX_RETRY_MS) });
        }
        return true;
      default:
        return true;
    }
  };

  return {
    feed: (chunk: string): Result.Result<ReadonlyArray<SlackSseFrame>, SlackError> => {
      let text = chunk;
      if (text.length === 0) return Result.succeed([]);
      if (atStart) {
        atStart = false;
        if (text.startsWith("﻿")) text = text.slice(1);
      }
      if (skipLeadingLf && text.length > 0) {
        skipLeadingLf = false;
        if (text.startsWith("\n")) text = text.slice(1);
      }
      // `pending` holds no line ending, so only the appended text needs scanning.
      const scanFrom = pending.length;
      pending += text;
      const frames: Array<SlackSseFrame> = [];
      let start = 0;
      for (let index = scanFrom; index < pending.length; index++) {
        const character = pending[index];
        if (character !== "\n" && character !== "\r") continue;
        if (index - start > MAX_LINE_LENGTH || !readLine(pending.slice(start, index), frames)) {
          return Result.fail(oversized());
        }
        if (character === "\r") {
          if (index + 1 === pending.length) skipLeadingLf = true;
          else if (pending[index + 1] === "\n") index++;
        }
        start = index + 1;
      }
      pending = pending.slice(start);
      if (pending.length > MAX_LINE_LENGTH) return Result.fail(oversized());
      return Result.succeed(frames);
    },
    lastEventId: (): string | undefined => (lastId === "" ? undefined : lastId),
  };
};
