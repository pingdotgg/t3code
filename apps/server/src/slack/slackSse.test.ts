import { describe, expect, it } from "vite-plus/test";

import { makeSlackSseDecoder } from "./slackSse.ts";

const feedAll = (chunks: ReadonlyArray<string>) => {
  const decoder = makeSlackSseDecoder();
  return { frames: chunks.flatMap((chunk) => decoder.feed(chunk)), decoder };
};

describe("makeSlackSseDecoder", () => {
  it("yields an Id frame for a block with an id and no data, and remembers the id", () => {
    const { frames, decoder } = feedAll(["id: 41\n\n"]);
    expect(frames).toEqual([{ _tag: "Id", id: "41" }]);
    expect(decoder.lastEventId()).toBe("41");
  });

  it("carries the last id on later events that have no id line", () => {
    const { frames, decoder } = feedAll(["id: 7\nevent: trigger\ndata: a\n\n", "data: b\n\n"]);
    expect(frames).toEqual([
      { _tag: "Event", event: "trigger", data: "a", id: "7" },
      { _tag: "Event", event: "message", data: "b", id: "7" },
    ]);
    expect(decoder.lastEventId()).toBe("7");
  });

  it("starts with no last id", () => {
    const { frames, decoder } = feedAll(["data: x\n\n"]);
    expect(frames).toEqual([{ _tag: "Event", event: "message", data: "x", id: undefined }]);
    expect(decoder.lastEventId()).toBeUndefined();
  });

  it("surfaces retry as a value and ignores a retry that is not all digits", () => {
    const { frames } = feedAll(["retry: 5000\n", "retry: 5s\nretry:\nretry: -1\n"]);
    expect(frames).toEqual([{ _tag: "Retry", millis: 5000 }]);
  });

  it("joins a line split across chunks", () => {
    const { frames } = feedAll(["ev", "ent: snap", "shot\nda", 'ta: {"a"', ":1}\n", "\n"]);
    expect(frames).toEqual([{ _tag: "Event", event: "snapshot", data: '{"a":1}', id: undefined }]);
  });

  it("accepts CRLF and lone CR line endings", () => {
    expect(feedAll(["id: 1\r\ndata: a\r\n\r\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a", id: "1" },
    ]);
    expect(feedAll(["data: a\rdata: b\r\r"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a\nb", id: undefined },
    ]);
  });

  it("treats a CRLF split across chunks as one line ending", () => {
    expect(feedAll(["data: a\r", "\ndata: b\r", "\n\r", "\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a\nb", id: undefined },
    ]);
  });

  it("turns each comment line into a Keepalive", () => {
    expect(feedAll([": ping\n:\n"]).frames).toEqual([{ _tag: "Keepalive" }, { _tag: "Keepalive" }]);
  });

  it("joins multi-line data with a newline and strips only one leading space", () => {
    expect(feedAll(["data: one\ndata:  two\ndata\ndata:three\n\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "one\n two\n\nthree", id: undefined },
    ]);
  });

  it("dispatches a data line with an empty value", () => {
    expect(feedAll(["data\n\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "", id: undefined },
    ]);
  });

  it("strips a leading byte order mark only at the start of the stream", () => {
    expect(feedAll(["\uFEFFdata: a\n\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a", id: undefined },
    ]);
    expect(feedAll(["data: a\n\n", "\uFEFFdata: b\n\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a", id: undefined },
    ]);
  });

  it("ignores an id that contains NUL", () => {
    const { frames, decoder } = feedAll(["id: 3\n\n", "id: 4\u0000x\n\n"]);
    expect(frames).toEqual([{ _tag: "Id", id: "3" }]);
    expect(decoder.lastEventId()).toBe("3");
  });

  it("dispatches nothing for a blank line without data or id, and resets the event name", () => {
    expect(feedAll(["event: trigger\n\n", "\n", "data: a\n\n"]).frames).toEqual([
      { _tag: "Event", event: "message", data: "a", id: undefined },
    ]);
  });

  it("reports an empty id as a reset, after which no id is remembered", () => {
    const { frames, decoder } = feedAll(["id: 9\n\n", "id\n\n", "data: a\n\n"]);
    expect(frames).toEqual([
      { _tag: "Id", id: "9" },
      { _tag: "Id", id: "" },
      { _tag: "Event", event: "message", data: "a", id: undefined },
    ]);
    expect(decoder.lastEventId()).toBeUndefined();
  });

  it("holds an unterminated line until its ending arrives", () => {
    const decoder = makeSlackSseDecoder();
    expect(decoder.feed("data: a\n\nid: 5")).toEqual([
      { _tag: "Event", event: "message", data: "a", id: undefined },
    ]);
    expect(decoder.lastEventId()).toBeUndefined();
    expect(decoder.feed("\n\n")).toEqual([{ _tag: "Id", id: "5" }]);
  });
});
