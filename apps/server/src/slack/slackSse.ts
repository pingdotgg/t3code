import type { SlackSseFrame } from "./SlackGateway.ts";

// Not Effect's Sse.decode: it fails the stream on `retry:` and hides the id of id-only frames, and resume needs both.
export const makeSlackSseDecoder = () => {
  let pending = "";
  let atStart = true;
  let skipLeadingLf = false;
  let eventType = "";
  let data = "";
  let idInBlock = false;
  let lastId = "";

  const readLine = (line: string, frames: Array<SlackSseFrame>) => {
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
      return;
    }
    if (line.startsWith(":")) {
      frames.push({ _tag: "Keepalive" });
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        eventType = value;
        return;
      case "data":
        data += `${value}\n`;
        return;
      case "id":
        if (!value.includes("\u0000")) {
          lastId = value;
          idInBlock = true;
        }
        return;
      case "retry":
        if (/^\d+$/.test(value)) frames.push({ _tag: "Retry", millis: Number(value) });
        return;
    }
  };

  return {
    feed: (chunk: string): ReadonlyArray<SlackSseFrame> => {
      let text = chunk;
      if (text.length === 0) return [];
      if (atStart) {
        atStart = false;
        if (text.startsWith("﻿")) text = text.slice(1);
      }
      if (skipLeadingLf && text.length > 0) {
        skipLeadingLf = false;
        if (text.startsWith("\n")) text = text.slice(1);
      }
      pending += text;
      const frames: Array<SlackSseFrame> = [];
      let start = 0;
      for (let index = 0; index < pending.length; index++) {
        const character = pending[index];
        if (character !== "\n" && character !== "\r") continue;
        readLine(pending.slice(start, index), frames);
        if (character === "\r") {
          if (index + 1 === pending.length) skipLeadingLf = true;
          else if (pending[index + 1] === "\n") index++;
        }
        start = index + 1;
      }
      pending = pending.slice(start);
      return frames;
    },
    lastEventId: (): string | undefined => (lastId === "" ? undefined : lastId),
  };
};
