import "../../index.css";
import {
  EnvironmentId,
  ThreadId,
  type GitConsoleEntry,
  type GitHistoryDiffInput,
  type GitHistoryFileContentsInput,
  type GitHistoryLogInput,
  type GitHistoryMutationAction,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { GTProvider, getTranslationsSnapshot } from "gt-react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useComposerDraftStore } from "~/composerDraftStore";
import { getThemeSnapshot, setAppearanceMode } from "~/hooks/useTheme";
import { initializeI18n } from "~/i18n/initializeI18n";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

import {
  fileContentsResultAtom,
  historyBrowserFixture as fixture,
  loadedFileContents,
} from "../../../test/gitHistoryFixture";

vi.mock("~/state/gitHistory", async () => {
  const { historyBrowserFixture: mockFixture, fileContentsResultAtom } =
    await import("../../../test/gitHistoryFixture");
  const fixture = mockFixture;
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const revision = Atom.make(0);
  const repository = Atom.make(AsyncResult.success(fixture.repository));
  const log = Atom.make(AsyncResult.success({ commits: [fixture.commit], nextOffset: null }));
  const empty = Atom.make(AsyncResult.success({ commits: [], nextOffset: null }));
  const detail = Atom.make(AsyncResult.success(fixture.detail));
  const helloDiff = Atom.make(AsyncResult.success({ patch: fixture.patch, truncated: false }));
  const byeDiff = Atom.make(
    AsyncResult.success({
      patch: fixture.patch.replaceAll("src/hello.txt", "bye.txt").replaceAll("hello world", "bye"),
      truncated: false,
    }),
  );
  const makeMockCommand = <I, O>(label: string, handler: (input: I) => O) => ({
    label,
    run: (_registry: unknown, arg: { input: I }) => Effect.succeed(handler(arg.input)),
    permissionAtom: () => Atom.make(fixture.canWrite),
  });

  return {
    gitHistory: {
      revision: () => revision,
      repository: () => repository,
      log: ({ input }: { input: GitHistoryLogInput }) => {
        if (
          input.query &&
          !fixture.commit.subject.toLowerCase().includes(input.query.toLowerCase())
        ) {
          return empty;
        }
        if (
          input.author &&
          input.author !== fixture.commit.author &&
          input.author !== fixture.commit.authorEmail
        ) {
          return empty;
        }
        if (input.path && input.path !== fixture.detail.files[0]?.path) return empty;
        const time = Date.parse(fixture.commit.committedAt) / 1000;
        return time < (input.since ?? 0) || time > (input.until ?? Infinity) ? empty : log;
      },
      detail: () => detail,
      diff: ({ input }: { input: GitHistoryDiffInput }) =>
        input.path === "bye.txt" ? byeDiff : helloDiff,
      fileContents: (_arg: { input: GitHistoryFileContentsInput }) => fileContentsResultAtom,
      workingTree: () =>
        Atom.make(
          AsyncResult.success({
            ...fixture.workingTreeClean,
            conflict: fixture.hasConflict
              ? { operation: "merge" as const, files: ["src/hello.txt"] }
              : null,
          }),
        ),
      stashFiles: () =>
        Atom.make(
          AsyncResult.success({
            files: [{ path: "src/hello.txt", oldPath: null, status: "M" }],
            patch: fixture.patch,
            truncated: false,
          }),
        ),
      fetch: makeMockCommand("test-fetch", () => [{ remote: "origin", error: null }]),
      mutate: makeMockCommand(
        "test-mutate",
        (input: { cwd: string; action: GitHistoryMutationAction }) => {
          fixture.mutations.push(input.action);
          const entry: GitConsoleEntry = {
            timestamp: new Date(2026, 0, 1, 15, 0, 0).toISOString(),
            command: ["git", input.action.kind],
            cwd: input.cwd,
            durationMs: 18,
            exitCode: 0,
            stdout: `Executed ${input.action.kind}`,
            stderr: "",
          };
          return {
            status: "ok" as const,
            message: "Done",
            commitSha: fixture.sha,
            consoleEntries: [entry],
          };
        },
      ),
      generateCommitMessage: makeMockCommand("test-ai-msg", () => ({
        subject: "feat(git): refine greeting output",
        body: "Keep full-file context visible.",
        message: "feat(git): refine greeting output\n\nKeep full-file context visible.",
      })),
    },
  };
});

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ label: "Remote development", connection: { phase: "connected" } }),
}));

import { clearGitConsoleEntries } from "./gitConsoleStore";
import { HistoryWindowsHost } from "./HistoryWindowsHost";
import { HistoryWorkspace } from "./HistoryWorkspace";
import {
  activeGitComposerTargetAtom,
  historyWindowsAtom,
  openGitHistoryWindow,
  setRememberedGitTab,
} from "./windows";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/repo", name: "Example" };

function setWriteAccess(allowed: boolean) {
  fixture.canWrite = allowed;
}

async function desktopViewport() {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1440, 900);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

function otherDocument() {
  const frame = document.createElement("iframe");
  frame.style.width = "900px";
  frame.style.height = "580px";
  document.body.append(frame);
  const child = frame.contentDocument!;
  child.documentElement.className = document.documentElement.className;
  child.documentElement.style.cssText = document.documentElement.style.cssText;
  for (const style of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    child.head.append(style.cloneNode(true));
  }
  return { child, element: frame, [Symbol.dispose]: () => frame.remove() };
}

function expectRenderedFullFileDiff(owner: Document, appearance: "light" | "dark") {
  const diff = owner.querySelector(".diff-render-surface");
  expect(diff).not.toBeNull();
  const container = diff!.querySelector("diffs-container")!;
  const shadow = container.shadowRoot!;
  expect(shadow.textContent).toContain("line 1 from start");
  expect(shadow.textContent).toContain("hello world");
  expect(shadow.textContent).toContain("line 6 to eof");
  expect(owner.defaultView!.getComputedStyle(container).colorScheme).toBe(appearance);
  expect(
    owner.defaultView!.getComputedStyle(shadow.querySelector("[data-diffs-header]")!).display,
  ).toBe("flex");
}

it.each(["light", "dark"] as const)(
  "renders %s 4-pane Log with always-visible timestamps, isolated portals, and full-file diffs",
  async (appearance) => {
    setWriteAccess(false);
    setRememberedGitTab(target, "log");
    const previousMode = getThemeSnapshot().appearanceMode;
    using _theme = { [Symbol.dispose]: () => setAppearanceMode(previousMode) };
    setAppearanceMode(appearance);
    await using _viewport = await desktopViewport();
    using frame = otherDocument();
    await using screen = await render(
      createPortal(
        <AppAtomRegistryProvider>
          <HistoryWorkspace target={target} container={frame.child.body} />
        </AppAtomRegistryProvider>,
        frame.child.body,
      ),
    );

    await vi.waitFor(() => expect(frame.child.body.textContent).toContain("Add greeting"));
    expect(frame.child.querySelector("form")!.getBoundingClientRect().height).toBeLessThan(48);

    const commitRow = Array.from(frame.child.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Add greeting"),
    )!;
    const timeEl = commitRow.querySelector("time")!;
    expect(timeEl.textContent).toContain("2026-01-01");
    expect(frame.child.defaultView!.getComputedStyle(timeEl).display).not.toBe("none");

    expect(frame.child.querySelector('[aria-label="Pull / Update"]')).toBeNull();
    expect(frame.child.querySelector('[aria-label="Push"]')).toBeNull();

    const settingsBtn = frame.child.querySelector<HTMLButtonElement>(
      '[aria-label="Presentation Settings"]',
    )!;
    await act(() => settingsBtn.click());
    await vi.waitFor(() => expect(frame.child.querySelector('[role="menu"]')).not.toBeNull());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(() => settingsBtn.click());

    await vi.waitFor(() =>
      expect(frame.child.body.textContent).toContain("A complete explanation."),
    );
    await vi.waitFor(() => expectRenderedFullFileDiff(frame.child, appearance));
    await screen.unmount();
  },
);

it("shows changed hunks while file contents load or fail, then the full file", async () => {
  setWriteAccess(false);
  setRememberedGitTab(target, "log");
  using _contents = {
    [Symbol.dispose]: () => appAtomRegistry.set(fileContentsResultAtom, loadedFileContents),
  };
  appAtomRegistry.set(fileContentsResultAtom, AsyncResult.initial(true));
  await using _viewport = await desktopViewport();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HistoryWorkspace target={target} container={document.body} />
    </AppAtomRegistryProvider>,
  );
  const diffText = () => document.querySelector("diffs-container")?.shadowRoot?.textContent;

  await vi.waitFor(() => expect(diffText()).toContain("hello world"));
  expect(diffText()).not.toContain("line 1 from start");

  await act(() =>
    appAtomRegistry.set(
      fileContentsResultAtom,
      AsyncResult.failure(Cause.fail(new Error("Contents unavailable"))),
    ),
  );
  await expect.element(screen.getByText("Contents unavailable")).toBeVisible();
  expect(diffText()).toContain("hello world");

  await act(() => appAtomRegistry.set(fileContentsResultAtom, loadedFileContents));
  await vi.waitFor(() => expect(diffText()).toContain("line 1 from start"));
  await expect.element(screen.getByText("Contents unavailable")).not.toBeInTheDocument();
});

it("validates date ranges, filters by User/Paths, and switches Author vs Commit timestamps", async () => {
  setWriteAccess(false);
  setRememberedGitTab(target, "log");
  await using _viewport = await desktopViewport();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HistoryWorkspace target={target} container={document.body} />
    </AppAtomRegistryProvider>,
  );

  await screen.getByRole("button", { name: "Date", exact: true }).click();
  await screen.getByLabelText("From", { exact: true }).fill("2026-01-03");
  await screen.getByLabelText("Through", { exact: true }).fill("2026-01-01");
  await screen.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toBeVisible();

  await screen.getByLabelText("From", { exact: true }).fill("2026-01-01");
  await screen.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: /Add greeting/ })).toBeVisible();

  await screen.getByRole("button", { name: "User", exact: true }).click();
  await screen.getByRole("button", { name: /Me \(ada@example\.test\)/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "Remove Author: ada@example.test" }))
    .toBeVisible();

  await screen.getByRole("button", { name: "Clear all conditions" }).click();
  await expect
    .element(screen.getByRole("button", { name: "Remove Author: ada@example.test" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Presentation Settings" }).click();
  await screen.getByRole("menuitemradio", { name: "Author Time" }).click();
  const rowTime = document.querySelector('section[aria-label="Commits"] time')!;
  expect(rowTime.getAttribute("datetime")).toBe(fixture.commit.authoredAt);
});

it("keeps the Chinese Log toolbar on one row in the 900px minimum window", async () => {
  setWriteAccess(true);
  setRememberedGitTab(target, "log");
  using frame = otherDocument();
  using _locale = { [Symbol.dispose]: () => initializeI18n(() => {}) };
  await using _screen = await render(
    createPortal(
      <AppAtomRegistryProvider>
        <GTProvider locale="zh" translations={await getTranslationsSnapshot("zh")}>
          <HistoryWorkspace target={target} container={frame.child.body} />
        </GTProvider>
      </AppAtomRegistryProvider>,
      frame.child.body,
    ),
  );
  await vi.waitFor(() => expect(frame.child.querySelector("form input")).not.toBeNull());
  const form = frame.child.querySelector("form")!;
  const input = form.querySelector("input")!.getBoundingClientRect();
  for (const button of form.querySelectorAll("button")) {
    const rect = button.getBoundingClientRect();
    expect(rect.top).toBeLessThan(input.bottom);
    expect(rect.bottom).toBeGreaterThan(input.top);
    expect(rect.right).toBeLessThanOrEqual(frame.child.documentElement.clientWidth);
  }
});

it("raises existing Git and DiffReview child windows via desktopBridge.revealChildWindow without remounting", async () => {
  setWriteAccess(false);
  setRememberedGitTab(target, "log");
  appAtomRegistry.set(historyWindowsAtom, []);
  await using _viewport = await desktopViewport();
  using gitFrame = otherDocument();
  using diffFrame = otherDocument();
  const gitChild = gitFrame.child.defaultView!;
  const diffChild = diffFrame.child.defaultView!;
  gitFrame.child.body.appendChild(gitFrame.child.createElement("div")).id = "git-history-root";
  diffFrame.child.body.appendChild(diffFrame.child.createElement("div")).id = "git-history-root";

  const revealChildWindow = vi.fn().mockResolvedValue(true);
  const previousBridge = window.desktopBridge;
  Object.assign(window, {
    desktopBridge: { ...previousBridge, revealChildWindow },
  });
  using _restoreBridge = {
    [Symbol.dispose]: () => {
      Object.assign(window, { desktopBridge: previousBridge });
      appAtomRegistry.set(historyWindowsAtom, []);
    },
  };

  using openSpy = vi
    .spyOn(window, "open")
    .mockImplementation((_url, name) =>
      String(name).startsWith("git-history-diff-") ? diffChild : gitChild,
    );
  using _gitClose = vi.spyOn(gitChild, "close").mockImplementation(() => {});
  using _diffClose = vi.spyOn(diffChild, "close").mockImplementation(() => {});

  await using host = await render(
    <AppAtomRegistryProvider>
      <HistoryWindowsHost />
    </AppAtomRegistryProvider>,
  );

  expect(openGitHistoryWindow(target)).toBe(true);
  expect(openSpy).toHaveBeenCalledTimes(1);
  await act(() => {
    gitChild.dispatchEvent(new Event("load"));
  });
  await vi.waitFor(() => expect(gitFrame.child.body.textContent).toContain("Add greeting"));

  const localTab = Array.from(
    gitFrame.child.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((tab) => tab.textContent?.includes("Local Changes"))!;
  await act(() => localTab.click());
  expect(localTab.getAttribute("aria-selected")).toBe("true");

  expect(openGitHistoryWindow(target)).toBe(true);
  expect(openSpy).toHaveBeenCalledTimes(1);
  expect(revealChildWindow).toHaveBeenCalledWith({
    frameName: expect.stringMatching(/^git-history-(?!diff-)/),
  });
  expect(localTab.getAttribute("aria-selected")).toBe("true");

  expect(openGitHistoryWindow(target, { detail: fixture.detail, path: "src/hello.txt" })).toBe(
    true,
  );
  expect(openSpy).toHaveBeenCalledTimes(2);
  await act(() => {
    diffChild.dispatchEvent(new Event("load"));
  });
  await vi.waitFor(() =>
    expect(diffFrame.child.querySelector("main h1")?.textContent).toBe("src/hello.txt"),
  );

  revealChildWindow.mockClear();
  expect(openGitHistoryWindow(target, { detail: fixture.detail, path: "bye.txt" })).toBe(true);
  expect(openSpy).toHaveBeenCalledTimes(2);
  expect(revealChildWindow).toHaveBeenCalledWith({
    frameName: expect.stringMatching(/^git-history-diff-/),
  });
  await vi.waitFor(() =>
    expect(diffFrame.child.querySelector("main h1")?.textContent).toBe("bye.txt"),
  );

  await act(() => {
    gitChild.dispatchEvent(new Event("pagehide"));
    diffChild.dispatchEvent(new Event("pagehide"));
  });
  await host.unmount();
});

it("commits selected files, generates AI commit messages, resolves conflicts with Ask AI, and logs to Console", async () => {
  setWriteAccess(true);
  fixture.mutations.length = 0;
  fixture.hasConflict = true;
  clearGitConsoleEntries(target);
  setRememberedGitTab(target, "local-changes");
  const activeThread = scopeThreadRef(target.environmentId, ThreadId.make("thread-conflict-1"));
  appAtomRegistry.set(activeGitComposerTargetAtom, activeThread);
  useComposerDraftStore.getState().setPrompt(activeThread, "");
  using _cleanup = {
    [Symbol.dispose]: () => {
      fixture.hasConflict = false;
      appAtomRegistry.set(activeGitComposerTargetAtom, null);
      clearGitConsoleEntries(target);
      setRememberedGitTab(target, "log");
    },
  };

  await using _viewport = await desktopViewport();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HistoryWorkspace target={target} container={document.body} />
    </AppAtomRegistryProvider>,
  );

  await expect.element(screen.getByText("Merge in progress")).toBeVisible();
  await screen.getByRole("button", { name: "Ask AI in Active Thread" }).click();
  expect(useComposerDraftStore.getState().getComposerDraft(activeThread)?.prompt).toContain(
    "@src/hello.txt",
  );

  await screen.getByRole("button", { name: "Accept Yours" }).click();
  expect(fixture.mutations).toContainEqual({
    kind: "conflictResolve",
    operation: "accept-ours",
    path: "src/hello.txt",
  });

  await screen.getByRole("button", { name: "Generate Commit Message" }).click();
  const composer = screen.getByRole("textbox", { name: "Commit Message" });
  await expect
    .element(composer)
    .toHaveValue("feat(git): refine greeting output\n\nKeep full-file context visible.");

  await screen.getByRole("button", { name: "Commit", exact: true }).click();
  expect(fixture.mutations).toContainEqual({
    kind: "commit",
    message: "feat(git): refine greeting output\n\nKeep full-file context visible.",
    paths: ["src/hello.txt"],
  });

  await screen.getByRole("tab", { name: "Console" }).click();
  await expect.element(screen.getByText("$ git conflictResolve")).toBeVisible();
  await expect.element(screen.getByText("$ git commit")).toBeVisible();
  await expect.element(screen.getByText("exit 0").first()).toBeVisible();
});
