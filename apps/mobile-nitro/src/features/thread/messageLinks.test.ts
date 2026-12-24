import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";

import { messageLinkTarget, threadLinkRef, workspaceFolderPath } from "./messageLinks.ts";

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

describe("workspaceFolderPath", () => {
  it.each([
    // As a reply's `[out](C:\\demo\\output\\)` reaches the link handler.
    ["C:/demo/output/", "C:\\demo", "output"],
    ["C:\\demo\\src\\app\\", "C:\\demo", "src/app"],
    ["C:/demo/", "C:\\demo", ""],
    ["src/app/", "/repo", "src/app"],
    ["C:/demo/output/a.ts", "C:\\demo", null],
    ["C:/other/output/", "C:\\demo", null],
    ["src/app/", null, null],
  ])("reads %s in %s as the folder %s", (path, workspaceRoot, folder) => {
    expect(workspaceFolderPath(path, workspaceRoot)).toBe(folder);
  });

  it("keeps the separator that names a folder through the link target", () => {
    expect(messageLinkTarget("C:/demo/output/", false, [])).toEqual({
      kind: "file",
      path: "C:/demo/output/",
    });
  });
});

describe("messageLinkTarget", () => {
  it("opens a thread route on the environment's own server as a thread", () => {
    const origins = ["https://t3.example.com:8443/"];
    expect(
      messageLinkTarget("https://t3.example.com:8443/env-there/thread-1", false, origins),
    ).toMatchObject({ kind: "thread", link: { environmentId: there } });
    expect(
      messageLinkTarget("https://t3.example.com:8443/api/environment", false, origins).kind,
    ).toBe("web");
  });

  it("routes each kind of link a message can hold", () => {
    expect(
      [
        "t3-thread://v2/env-there/thread-1",
        "https://app.t3.codes/threads/env-there/thread-1",
        "https://github.com/pingdotgg/t3code/pull/49508",
        "//example.com/docs",
        "http://localhost:3000/page",
        "http://0.0.0.0:5173",
        "mailto:hello@example.com",
        "/repo/src/http.ts:42",
        "src/http.ts",
        "t3-settings://general",
        "/workflows?env=env-there&run=run-1",
        "/workflows?env=%20&run=run-1",
      ].map((href) => {
        const target = messageLinkTarget(href);
        return target.kind === "thread"
          ? `thread ${target.link.environmentId} ${target.link.threadId}`
          : target.kind === "file"
            ? `file ${target.path} ${target.line}`
            : target.kind === "workflowRun"
              ? `workflowRun ${target.run.environmentId} ${target.run.runId}`
              : target.kind === "none"
                ? "none"
                : `${target.kind} ${target.url}`;
      }),
    ).toEqual([
      "thread env-there thread-1",
      "thread env-there thread-1",
      "web https://github.com/pingdotgg/t3code/pull/49508",
      "web https://example.com/docs",
      "loopback http://localhost:3000/page",
      "loopback http://localhost:5173/",
      "external mailto:hello@example.com",
      "file /repo/src/http.ts 42",
      "file src/http.ts undefined",
      "none",
      "workflowRun env-there run-1",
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
