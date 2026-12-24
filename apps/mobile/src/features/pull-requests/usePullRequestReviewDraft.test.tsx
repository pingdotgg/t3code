import { RegistryContext } from "@effect/atom-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { pullRequestReviewKey } from "./pullRequestReviewDrafts";
import { usePullRequestReviewDraft } from "./usePullRequestReviewDraft";

const disk = vi.hoisted(() => ({
  contents: Promise.withResolvers<string>(),
  written: [] as string[],
}));

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = true;
    text = () => disk.contents.promise;
  },
  Paths: { document: "document" },
}));
vi.mock("../../lib/atomic-file", () => ({
  writeFileAtomically: async (_file: unknown, contents: string) => void disk.written.push(contents),
}));

const params = { environmentId: "mac", projectId: "app", repository: "acme/app", number: 7 };
const saved = (comment: string) => ({ summary: "", comment, comments: [] });

it("keeps a reply typed while saved drafts load, next to the other saved replies", async () => {
  const replies = new Map<string, ReturnType<typeof usePullRequestReviewDraft>>();
  function Reply({ discussionId }: { readonly discussionId: string }) {
    replies.set(discussionId, usePullRequestReviewDraft(params, discussionId));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Reply discussionId="one" />
        <Reply discussionId="two" />
      </RegistryContext.Provider>,
    ),
  );
  await act(async () =>
    replies.get("one")!.update((draft) => ({ ...draft, comment: "Typed just now" })),
  );
  const drafts = {
    [pullRequestReviewKey(params, "one")]: saved("Older reply"),
    [pullRequestReviewKey(params, "two")]: saved("Other reply"),
  };
  await act(async () => disk.contents.resolve(JSON.stringify({ version: 1, drafts })));
  await vi.waitFor(() => expect(disk.written).toHaveLength(1));

  expect(replies.get("one")!.draft.comment).toBe("Typed just now");
  expect(replies.get("two")!.draft.comment).toBe("Other reply");
  expect(JSON.parse(disk.written[0]!).drafts).toEqual({
    ...drafts,
    [pullRequestReviewKey(params, "one")]: saved("Typed just now"),
  });
  await act(async () => root.unmount());
});
