import { RegistryContext } from "@effect/atom-react";
import { pullRequestPendingEditsAtom } from "@t3tools/client-runtime/state/pull-requests";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestReviewThread } from "@t3tools/contracts/pullRequest";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { registerCommands } from "~/shortcuts/dispatcher";
import { act, render } from "../../../test/render";
import { PendingReviewCommentCard, ReviewThreadCard } from "./PullRequestReviewAnnotation";
import { usePullRequestReviewStore } from "./pullRequestReviewStore";

const thread: PullRequestReviewThread = {
  id: "thread",
  path: "a.ts",
  line: 3,
  side: "right",
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: "comment",
      author: { login: "reviewer", name: null, avatarUrl: null },
      body: "Rename this.",
      createdAt: "2026-09-01T00:00:00Z",
      url: null,
    },
  ],
};

it("keeps a review reply open and unsent on IME, held and modified keys", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const heard: Array<{ key: string; consumed: boolean }> = [];
  using _observer = {
    [Symbol.dispose]: registerCommands(
      {},
      { observe: (event, consumed) => heard.push({ key: event.key, consumed }) },
    ),
  };
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");

  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const keys of [
      { key: "Escape" },
      { key: "Enter", ctrlKey: true },
      { key: "Enter", metaKey: true },
    ]) {
      const label = JSON.stringify({ ...keys, ...composing });
      const event = new KeyboardEvent("keydown", {
        ...keys,
        ...composing,
        bubbles: true,
        cancelable: true,
      });
      await act(() => reply().element().dispatchEvent(event));
      expect(event.defaultPrevented, label).toBe(false);
      // The pull requests page leaves on an Escape nothing consumed.
      expect(heard, label).toEqual([]);
      await expect.element(reply()).toHaveValue("Draft");
    }
  }

  for (const keys of [
    { key: "Escape", repeat: true },
    { key: "Escape", shiftKey: true },
    { key: "Enter", ctrlKey: true, repeat: true },
  ]) {
    const label = JSON.stringify(keys);
    const event = new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true });
    await act(() => reply().element().dispatchEvent(event));
    expect(event.defaultPrevented, label).toBe(true);
    expect(heard, label).toEqual([]);
    await expect.element(reply()).toHaveValue("Draft");
  }
  expect(onReply).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(reply()).not.toBeInTheDocument();
  expect(heard).toEqual([]);

  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onReply).toHaveBeenCalledExactlyOnceWith("Draft");
});

it("lays a pending right-to-left comment out right to left, as its editor did", async () => {
  await using screen = await render(
    <PendingReviewCommentCard
      comment={{
        id: "pending",
        body: "يرجى إعادة تسمية `fetchUser` هنا.",
        path: "a.ts",
        position: { kind: "added", newLine: 3 },
      }}
      onRemove={() => {}}
    />,
  );
  const body = screen.getByText("يرجى إعادة تسمية `fetchUser` هنا.");
  await expect.element(body).toHaveAttribute("dir", "rtl");
});

it("resolves a conversation once on a double-click or a held Enter", async () => {
  const onToggleResolved = vi.fn();
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply={false}
      canResolve
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={async () => true}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={onToggleResolved}
      onReacted={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Resolve", exact: true }).dblClick();
  expect(onToggleResolved).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Enter>3/}");
  expect(onToggleResolved).toHaveBeenCalledTimes(2);
});

it("keeps the indentation of a reply that opens with indented code", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await screen
    .getByRole("textbox", { name: "Reply to this conversation" })
    .fill("\n    const name = user.name;\n    return name;\n\n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  // Four leading spaces open an indented code block on the host.
  expect(onReply).toHaveBeenCalledExactlyOnceWith("    const name = user.name;\n    return name;");
});

it("keeps a reply typed while the previous one was sending", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("environment");
  const reference = { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 };
  const edits = pullRequestPendingEditsAtom(environmentId);
  let entry: never | null = null;
  const sends: Array<(sent: boolean) => void> = [];
  const onReply = vi.fn(() => {
    const comment = { threadId: "typing-while-sending", entry, known: new Set<string>() };
    registry.set(edits, [{ reference, comment }]);
    const answer = Promise.withResolvers<boolean>();
    sends.push((sent) => {
      registry.set(edits, []);
      answer.resolve(sent);
    });
    return answer.promise;
  });
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ReviewThreadCard
        thread={{ ...thread, id: "typing-while-sending" }}
        workspaceRoot="/workspace"
        canReply
        canResolve={false}
        canReact={false}
        environmentId={environmentId}
        reference={reference}
        completionScope={null}
        pending={false}
        onReply={onReply}
        onLoadMore={async () => null}
        canEditComment={() => false}
        onEditComment={async () => false}
        onToggleResolved={() => {}}
        onReacted={() => {}}
      />
    </RegistryContext.Provider>,
  );
  const reply = page.getByRole("textbox", { name: "Reply to this conversation" });
  const replyButton = page.getByRole("button", { name: "Reply", exact: true });
  await replyButton.click();
  await reply.fill("First");
  await replyButton.dblClick();
  await reply.fill("Second");
  await act(() => sends[0]?.(true));
  await expect.element(reply).toHaveValue("Second");
  // The review store is what survives a reload.
  const savedReplies = () => Object.values(usePullRequestReviewStore.getState().commentBodies);
  expect(savedReplies()).toEqual(["Second"]);

  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await act(() => sends[1]?.(true));
  expect(onReply.mock.calls).toEqual([["First"], ["Second"]]);
  expect(savedReplies()).toEqual([]);
  await expect.element(reply).not.toBeInTheDocument();

  entry = { sending: true } as never;
  await replyButton.click();
  await reply.fill("Third");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await act(() => sends[2]?.(false));
  await expect.element(reply).toHaveValue("Third");
});
