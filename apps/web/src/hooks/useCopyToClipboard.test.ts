import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ThreadId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { COMPOSER_CONTEXT_CLIPBOARD_MIME } from "@t3tools/shared/composerContextClipboard";

import { toastManager } from "../components/ui/toast";
import { copyActiveReference, resolveActiveReferenceCopyTarget } from "../lib/copyThreadReference";
import { writePngToClipboard, writeTextToClipboard } from "./useCopyToClipboard";

describe("writeTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps caller-built rich HTML when attaching a context fragment", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText: vi.fn() } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Blob>) {}
      },
    );
    const fragment = JSON.stringify({ version: 1, source: {}, records: [] });
    const rich = "<p><strong>Message</strong></p>";

    await expect(
      writeTextToClipboard("Message", undefined, {
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment,
        "text/html": rich,
      }),
    ).resolves.toBe(true);

    const items = write.mock.calls[0]![0] as Array<{ data: Record<string, Blob> }>;
    const html = await items[0]!.data["text/html"]!.text();
    expect(html).toContain(rich);
    expect(html).toContain("data-t3-context-fragment=");
  });

  it("falls back to execCommand when navigator.clipboard.writeText rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    const execCommand = vi.fn().mockReturnValue(true);
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      remove: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const range = { selectNodeContents: vi.fn() };
    const selection = {
      toString: () => "",
      removeAllRanges: vi.fn(),
      addRange: vi.fn(),
    };
    vi.stubGlobal("window", { getSelection: () => selection });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("document", {
      activeElement: null,
      body: { appendChild: vi.fn() },
      createElement: () => textarea,
      createRange: () => range,
      execCommand,
    });

    await expect(writeTextToClipboard("https://example.ts.net/pair#token=abc")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("https://example.ts.net/pair#token=abc");
    expect(range.selectNodeContents).toHaveBeenCalledWith(textarea);
    expect(execCommand).toHaveBeenCalledWith("copy");
  });

  it("restores the prior document selection after restoring focus in the execCommand fallback", async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    const execCommand = vi.fn().mockReturnValue(true);
    const events: string[] = [];
    const clonedPriorRange = { id: "prior-cloned" };
    const priorRange = { cloneRange: vi.fn(() => clonedPriorRange) };
    const previouslyFocused = {
      focus: vi.fn(() => {
        events.push("restore-focus");
      }),
    };
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      remove: vi.fn(),
      focus: vi.fn(() => {
        events.push("focus-textarea");
      }),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const copyRange = { selectNodeContents: vi.fn() };
    const selection = {
      rangeCount: 1,
      getRangeAt: vi.fn(() => {
        events.push("save-selection");
        return priorRange;
      }),
      toString: () => "",
      removeAllRanges: vi.fn(() => {
        events.push("clear-selection");
      }),
      addRange: vi.fn((r: unknown) => {
        events.push(r === clonedPriorRange ? "restore-selection" : "select-textarea");
      }),
    };
    vi.stubGlobal("window", { getSelection: () => selection });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("document", {
      activeElement: previouslyFocused,
      body: { appendChild: vi.fn() },
      createElement: () => textarea,
      createRange: () => copyRange,
      execCommand,
    });

    await expect(writeTextToClipboard("https://example.ts.net/pair#token=abc")).resolves.toBe(true);
    expect(priorRange.cloneRange).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "save-selection",
      "focus-textarea",
      "clear-selection",
      "select-textarea",
      "restore-focus",
      "clear-selection",
      "restore-selection",
    ]);
  });
});

describe("writePngToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts the write before the image is ready, so the click still counts", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { write } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    let finish: (png: Blob) => void = () => {};
    const png = new Promise<Blob>((resolve) => {
      finish = resolve;
    });

    const copied = writePngToClipboard(() => png);
    expect(write).toHaveBeenCalledTimes(1);
    const items = write.mock.calls[0]![0] as Array<{ data: Record<string, Promise<Blob>> }>;
    expect(items[0]!.data["image/png"]).toBe(png);
    finish(new Blob([], { type: "image/png" }));
    await expect(copied).resolves.toBe(true);
  });
});

describe("resolveActiveReferenceCopyTarget", () => {
  const envId = EnvironmentId.make("env-1");
  const threadRef = { environmentId: envId, threadId: ThreadId.make("thread-1") };
  const thread = {
    threadRef,
    title: "Main thread",
    linkedPullRequestUrl: null,
  };
  const linkedPr: ThreadPullRequestLink = {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number: 99,
    url: "https://github.com/pingdotgg/t3code/pull/99",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };

  it("copies the browser URL when a loaded browser tab is active", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" },
        browserUrl: "https://example.com/docs",
        thread: { ...thread, pullRequests: [linkedPr] },
      }),
    ).toMatchObject({
      kind: "browser-url",
      value: "https://example.com/docs",
      paletteTitle: "Copy browser URL",
      successTitle: "Browser URL copied",
    });
  });

  it("falls back to the thread reference when a browser tab is blank", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "browser:new", kind: "preview", resourceId: null },
        browserUrl: null,
        thread,
      }),
    ).toMatchObject({
      kind: "thread",
      value: "https://app.t3.codes/threads/env-1/thread-1",
      paletteTitle: "Copy thread",
      successTitle: "Thread copied",
    });
  });

  it("copies the open PR or MR link and returns null while an open PR is still loading", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "pull-request:gitlab.com:group/repo#42",
          kind: "pull-request",
          projectId: "proj-1",
          host: "gitlab.com",
          repository: "group/repo",
          number: 42,
        },
        pullRequestUrl: "https://gitlab.com/group/repo/-/merge_requests/42",
        thread,
      }),
    ).toMatchObject({
      kind: "pull-request",
      value: "https://gitlab.com/group/repo/-/merge_requests/42",
      paletteTitle: "Copy MR link",
      successTitle: "MR link copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "pull-request:github.com:pingdotgg/t3code#14",
          kind: "pull-request",
          projectId: "proj-1",
          repository: "pingdotgg/t3code",
          number: 14,
        },
        pullRequestUrl: null,
        thread: { ...thread, pullRequests: [linkedPr] },
      }),
    ).toBeNull();
  });

  it("copies the open issue link and returns null while an open issue is still loading", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "issue:github:owner/repo#7",
          kind: "issue",
          projectId: "proj-1",
          tracker: "github",
          scope: "owner/repo",
          key: "7",
        },
        issueUrl: "https://github.com/owner/repo/issues/7",
        thread,
      }),
    ).toMatchObject({
      kind: "issue",
      value: "https://github.com/owner/repo/issues/7",
      paletteTitle: "Copy issue link",
      successTitle: "Issue link copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "issue:github:owner/repo#7",
          kind: "issue",
          projectId: "proj-1",
          tracker: "github",
          scope: "owner/repo",
          key: "7",
        },
        issueUrl: null,
        thread,
      }),
    ).toBeNull();
  });

  it("copies file and folder paths for file and files surfaces", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "file:src/app.ts",
          kind: "file",
          relativePath: "src/app.ts",
          revealLine: null,
          revealRequestId: 0,
        },
        workspaceRoot: "/repo",
        thread,
      }),
    ).toMatchObject({
      kind: "file",
      value: "src/app.ts",
      paletteTitle: "Copy file path",
      successTitle: "File path copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "files", kind: "files" },
        workspaceRoot: "/repo",
        thread,
      }),
    ).toMatchObject({
      kind: "folder",
      value: "/repo",
      paletteTitle: "Copy folder path",
      successTitle: "Folder path copied",
    });
  });

  it("copies turn file paths and commit SHAs in diff surfaces, falling back for branch diffs", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "diff", kind: "diff" },
        diffSelection: {
          kind: "turn",
          turnId: "run-1" as never,
          filePath: "src/index.ts",
          revealRequestId: 1,
        },
        workspaceRoot: "/repo",
        thread,
      }),
    ).toMatchObject({
      kind: "file",
      value: "src/index.ts",
      successTitle: "File path copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "diff", kind: "diff" },
        diffSelection: { kind: "commit", sha: "abc1234", baseRef: "main" },
        thread,
      }),
    ).toMatchObject({
      kind: "commit",
      value: "abc1234",
      paletteTitle: "Copy commit SHA",
      successTitle: "Commit SHA copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: { id: "diff", kind: "diff" },
        diffSelection: { kind: "branch", baseRef: "main" },
        thread: { ...thread, pullRequests: [linkedPr] },
      }),
    ).toMatchObject({
      kind: "pull-request",
      value: linkedPr.url,
    });
  });

  it("copies side chat and linked thread references when open in the right panel", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "thread:side-1",
          kind: "thread",
          threadId: ThreadId.make("side-1"),
        },
        panelEnvironmentId: envId,
        sideThreadTitle: "Side investigation",
        thread,
      }),
    ).toMatchObject({
      kind: "thread",
      value: "https://app.t3.codes/threads/env-1/side-1",
      description: "Side investigation",
      successTitle: "Thread copied",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: {
          id: "linked-thread:env-1:env-2:remote-1",
          kind: "linked-thread",
          viaEnvironmentId: envId,
          environmentId: EnvironmentId.make("env-2"),
          threadId: ThreadId.make("remote-1"),
          label: "Remote box",
          title: "Remote thread",
        },
        thread,
      }),
    ).toMatchObject({
      kind: "thread",
      value: "https://app.t3.codes/threads/env-2/remote-1",
      description: "Remote thread",
      successTitle: "Thread copied",
    });
  });

  it("preserves thread and linked PR fallback when the right panel is closed", () => {
    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: null,
        thread,
      }),
    ).toMatchObject({
      kind: "thread",
      value: "https://app.t3.codes/threads/env-1/thread-1",
    });

    expect(
      resolveActiveReferenceCopyTarget({
        activeSurface: null,
        thread: { ...thread, pullRequests: [linkedPr] },
      }),
    ).toMatchObject({
      kind: "pull-request",
      value: linkedPr.url,
      successTitle: "PR link copied",
    });
  });
});

describe("copyActiveReference", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows a replacement success toast only when notifySuccess is enabled", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const addSpy = vi.spyOn(toastManager, "add").mockReturnValue("toast-1");
    const closeSpy = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);

    const target = resolveActiveReferenceCopyTarget({
      activeSurface: { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" },
      browserUrl: "https://example.com/",
      thread: null,
    })!;

    await copyActiveReference(target);
    expect(writeText).toHaveBeenCalledWith("https://example.com/");
    expect(addSpy).not.toHaveBeenCalled();

    await copyActiveReference(target, { notifySuccess: true });
    expect(addSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "success",
        title: "Browser URL copied",
        description: "https://example.com/",
      }),
    );

    await copyActiveReference(target, { notifySuccess: true });
    expect(closeSpy).toHaveBeenCalledWith("toast-1");
  });
});
