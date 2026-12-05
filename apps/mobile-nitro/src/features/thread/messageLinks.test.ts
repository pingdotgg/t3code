import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  messageLinkMenuItems,
  messageLinkTarget,
  threadLinkRef,
  threadLinkStep,
} from "./messageLinks.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const ref = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});
const known = (...refs: ReadonlyArray<ScopedThreadRef>) => ({
  has: (candidate: ScopedThreadRef) =>
    refs.some(
      (entry) =>
        entry.environmentId === candidate.environmentId && entry.threadId === candidate.threadId,
    ),
  refs: () => refs,
});

describe("messageLinkTarget", () => {
  it("routes each kind of link a message can hold", () => {
    expect(
      [
        "t3-thread://v2/env-there/thread-1",
        "t3-thread://v1/thread-1",
        "https://app.t3.codes/threads/env-there/thread-1",
        "https://github.com/pingdotgg/t3code/pull/49508",
        "//example.com/docs",
        "http://localhost:3000/page",
        "http://0.0.0.0:5173",
        "mailto:hello@example.com",
        "tel:+15555550100",
        "/repo/src/http.ts:42",
        "src/http.ts",
        "t3-settings://general",
      ].map((href) => {
        const target = messageLinkTarget(href);
        return target.kind === "thread"
          ? `thread ${target.link.environmentId} ${target.link.threadId}`
          : target.kind === "file"
            ? `file ${target.path} ${target.line}`
            : target.kind === "none"
              ? "none"
              : `${target.kind} ${target.url}`;
      }),
    ).toEqual([
      "thread env-there thread-1",
      "thread null thread-1",
      "thread env-there thread-1",
      "web https://github.com/pingdotgg/t3code/pull/49508",
      "web https://example.com/docs",
      "loopback http://localhost:3000/page",
      "loopback http://localhost:5173/",
      "external mailto:hello@example.com",
      "external tel:+15555550100",
      "file /repo/src/http.ts 42",
      "file src/http.ts undefined",
      "none",
    ]);
  });

  it("opens a localhost page as a web link when the preview tunnel is off", () => {
    expect(messageLinkTarget("http://localhost:3000/page", true)).toEqual({
      kind: "web",
      url: "http://localhost:3000/page",
    });
  });
});

describe("threadLinkRef", () => {
  const v1 = { environmentId: null, threadId: ThreadId.make("thread-1") };

  it("opens a v2 link in the environment it names, known to this device or not", () => {
    expect(
      threadLinkRef({ environmentId: there, threadId: ThreadId.make("thread-1") }, here, known()),
    ).toEqual(ref(there, "thread-1"));
  });

  it("places a v1 link in the message's environment, else in the only one with that thread", () => {
    expect(threadLinkRef(v1, here, known(ref(here, "thread-1"), ref(there, "thread-1")))).toEqual(
      ref(here, "thread-1"),
    );
    expect(threadLinkRef(v1, here, known(ref(there, "thread-1")))).toEqual(ref(there, "thread-1"));
    expect(threadLinkRef(v1, here, known())).toEqual(ref(here, "thread-1"));
  });
});

describe("threadLinkStep", () => {
  const thread = (target: ScopedThreadRef) => ({ name: "Thread", params: target });
  const a = ref(here, "a");
  const b = ref(here, "b");

  it("stays on the open thread, goes back to the one below, and pushes any other", () => {
    const routes = [{ name: "Home" }, thread(a), thread(b)];
    expect(threadLinkStep(routes, 2, b)).toBe("stay");
    expect(threadLinkStep(routes, 2, a)).toBe("pop");
    expect(threadLinkStep(routes, 2, ref(there, "a"))).toBe("push");
    expect(threadLinkStep([{ name: "Home" }, thread(a), { name: "ThreadFile" }], 2, a)).toBe("pop");
  });
});

describe("messageLinkMenuItems", () => {
  it("gives thread, localhost and file links their own menus and leaves web links the default", () => {
    expect(
      messageLinkMenuItems(messageLinkTarget("t3-thread://v2/env-there/thread-1"), null),
    ).toEqual(["open-thread", "copy-thread-link"]);
    expect(messageLinkMenuItems(messageLinkTarget("http://localhost:3000"), null)).toEqual([
      "open-on-device",
      "copy-link",
    ]);
    expect(
      messageLinkMenuItems(messageLinkTarget("/repo/src/http.ts:42"), {
        fullPath: "/repo/src/http.ts",
        relativePath: "src/http.ts",
      }),
    ).toEqual(["copy-full-path", "copy-relative-path", "open-file"]);
    expect(messageLinkMenuItems(messageLinkTarget("https://example.com"), null)).toEqual([]);
  });
});
