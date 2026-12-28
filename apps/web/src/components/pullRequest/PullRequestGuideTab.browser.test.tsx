import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { FileDiffMetadata } from "@pierre/diffs";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const guideDiffFiles = vi.hoisted(() => new Map<string, FileDiffMetadata>());
vi.mock(import("./guide/useReviewGuideWriter"), () => ({ useReviewGuideWriter: vi.fn() }));
vi.mock(import("./guide/useGuideDiffFiles"), () => ({
  useGuideDiffFiles: () => ({
    files: guideDiffFiles,
    loading: false,
    error: null,
    retry: () => {},
  }),
}));
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { useChatShortcuts } from "../chat/useChatShortcuts";
import { useReviewGuideWriter } from "./guide/useReviewGuideWriter";
import { PullRequestGuideTab } from "./PullRequestGuideTab";

const reference: PullRequestRef = {
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};

const threeStopGuide: PullRequestReviewGuide = {
  headSha: "head",
  generatedAt: "2026-11-07T00:00:00.000Z",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } as never,
  stops: ["First", "Second", "Third"].map((title) => ({
    title,
    summary: `Prose for the ${title.toLowerCase()} stop.`,
    attention: null,
    excerpts: [],
    files: [],
    notes: [],
    questions: [],
  })),
};

const getShortcutContext = () => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
});

function ChatBeside({
  composerKeys,
  maximizedAway,
}: {
  composerKeys: string[];
  maximizedAway: boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTypedTextAtEnd: (key: string) => {
          composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return <div data-chat-column-maximized-away={maximizedAway ? "true" : "false"} />;
}

it("steps with J and K beside a chat, also after a stop button or while the chat is maximized away", async () => {
  vi.mocked(useReviewGuideWriter).mockReturnValue({
    query: { isPending: false, error: null } as never,
    data: { guide: threeStopGuide, run: null, currentHeadSha: "head" },
    running: false,
    canWrite: false,
    write: async () => {},
  });
  const composerKeys: string[] = [];

  const tree = (maximizedAway: boolean) => (
    <>
      <ChatBeside composerKeys={composerKeys} maximizedAway={maximizedAway} />
      <PullRequestGuideTab
        environmentId={EnvironmentId.make("environment")}
        reference={reference}
        title="Test pull request"
        workspaceRoot="/workspace"
        active
        getShortcutContext={getShortcutContext}
        canComment={false}
        rangeComments={false}
        completionScope={null}
        onAskAboutLines={null}
        onAskAboutStop={null}
        onFinishReview={null}
        onOpenFile={() => {}}
      />
    </>
  );
  await using screen = await render(tree(true));

  await userEvent.keyboard("j");
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  await screen.rerender(tree(false));
  await userEvent.click(screen.getByText("Prose for the second stop."));
  await userEvent.keyboard("k");
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Next stop" }));
  await userEvent.keyboard("j");
  await expect.element(screen.getByText("Prose for the third stop.")).toBeVisible();
  await userEvent.keyboard("k");
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "J", bubbles: true, cancelable: true, composed: true }),
  );
  await expect.element(screen.getByText("Prose for the third stop.")).toBeVisible();
  // The K key on a Russian layout.
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "л",
      code: "KeyK",
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  await userEvent.keyboard("a");
  expect(composerKeys).toEqual(["a"]);
});

it("leaves a non-Latin key to a shortcut configured on it", async () => {
  vi.mocked(useReviewGuideWriter).mockReturnValue({
    query: { isPending: false, error: null } as never,
    data: { guide: threeStopGuide, run: null, currentHeadSha: "head" },
    running: false,
    canWrite: false,
    write: async () => {},
  });
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "j", command: "thread.jump.1", when: "rightPanelOpen" },
  ]);
  const get = appAtomRegistry.get.bind(appAtomRegistry);
  using _keybindings = vi
    .spyOn(appAtomRegistry, "get")
    .mockImplementation(((atom: Parameters<typeof get>[0]) =>
      atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
  await using screen = await render(
    <PullRequestGuideTab
      environmentId={EnvironmentId.make("environment")}
      reference={{ ...reference, number: 2 }}
      title="Test pull request"
      workspaceRoot="/workspace"
      active
      getShortcutContext={() => ({ ...getShortcutContext(), rightPanelOpen: true })}
      canComment={false}
      rangeComments={false}
      completionScope={null}
      onAskAboutLines={null}
      onAskAboutStop={null}
      onFinishReview={null}
      onOpenFile={() => {}}
    />,
  );
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();

  // The thread's own panel state decides the binding, and a focused button skips the composer.
  const russianJ = new KeyboardEvent("keydown", {
    key: "о",
    code: "KeyJ",
    bubbles: true,
    cancelable: true,
  });
  const nextStop = screen.getByRole("button", { name: "Next stop" }).element();
  (nextStop as HTMLElement).focus();
  nextStop.dispatchEvent(russianJ);
  expect(russianJ.defaultPrevented).toBe(false);
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();
});
