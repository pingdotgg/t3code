import {
  EMPTY_REVIEW_DRAFT,
  pullRequestReviewKey,
} from "@t3tools/client-runtime/pull-request-review-drafts";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createPullRequestReviewDraftStore } from "./pullRequestReviewDrafts.logic.ts";

const prA = {
  environmentId: EnvironmentId.make("env-1"),
  projectId: "proj-1",
  repository: "org/repo",
  number: 1,
};
const prB = {
  environmentId: EnvironmentId.make("env-1"),
  projectId: "proj-1",
  repository: "org/repo",
  number: 2,
};

it("keeps saved drafts intact after a failed read and retries on reopen", async () => {
  const keyA = pullRequestReviewKey(prA);
  const keyB = pullRequestReviewKey(prB);
  let storedFile: string | undefined = JSON.stringify({
    version: 1,
    drafts: {
      [keyA]: {
        summary: "Existing summary",
        comment: "Existing comment",
        comments: [
          {
            id: "c1",
            headSha: "abc123",
            code: "const x = 1;",
            path: "src/app.ts",
            position: { kind: "added", newLine: 10 },
            body: "Pending line comment",
          },
        ],
      },
    },
  });
  let failReads = true;
  const registry = AtomRegistry.make();

  const store = createPullRequestReviewDraftStore(
    () => ({
      readCacheFile: async () => {
        if (failReads) throw new Error("read failed");
        return storedFile;
      },
      writeCacheFile: async (_path, contents) => {
        storedFile = contents;
      },
    }),
    registry,
    () => "Could not restore review drafts.",
    () => "Could not save review drafts.",
  );

  await store.load();
  expect(registry.get(store.state).ready).toBe(false);
  expect(registry.get(store.state).error).toBe("Could not restore review drafts.");

  store.update(keyB, (draft) => ({ ...draft, comment: "Should be ignored" }));
  expect(await store.flush()).toBe(false);

  failReads = false;
  await store.load();
  expect(registry.get(store.state).ready).toBe(true);
  expect(registry.get(store.state).error).toBeNull();

  store.update(keyB, (draft) => ({ ...draft, comment: "Review B comment" }));
  expect(await store.flush()).toBe(true);

  const persisted = JSON.parse(storedFile);
  expect(persisted.drafts[keyA].summary).toBe("Existing summary");
  expect(persisted.drafts[keyA].comments).toHaveLength(1);
  expect(persisted.drafts[keyB].comment).toBe("Review B comment");
});

it("works on first use when the drafts file does not exist", async () => {
  const keyB = pullRequestReviewKey(prB);
  let storedFile: string | undefined;
  const registry = AtomRegistry.make();

  const store = createPullRequestReviewDraftStore(
    () => ({
      readCacheFile: async () => storedFile,
      writeCacheFile: async (_path, contents) => {
        storedFile = contents;
      },
    }),
    registry,
    () => "Could not restore review drafts.",
    () => "Could not save review drafts.",
  );

  await store.load();
  expect(registry.get(store.state).ready).toBe(true);
  expect(registry.get(store.state).error).toBeNull();
  expect(registry.get(store.state).drafts[keyB] ?? EMPTY_REVIEW_DRAFT).toEqual(EMPTY_REVIEW_DRAFT);

  store.update(keyB, (draft) => ({ ...draft, summary: "First review" }));
  expect(await store.flush()).toBe(true);

  const persisted = JSON.parse(storedFile!);
  expect(persisted.drafts[keyB].summary).toBe("First review");
});
