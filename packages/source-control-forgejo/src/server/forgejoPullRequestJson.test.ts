import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ForgejoCommit, forgejoCommit } from "./forgejoPullRequestJson.ts";

const decodeCommit = Schema.decodeUnknownEffect(ForgejoCommit);

it.effect("keeps the Git author of a commit with no linked Forgejo account", () =>
  Effect.gen(function* () {
    const commit = yield* decodeCommit({
      sha: "abc123",
      author: null,
      commit: {
        message: "Greeting\n\nBody",
        author: { name: "  Ada Lovelace  " },
        committer: { date: "2026-01-02T03:04:05Z" },
      },
      parents: [],
    });

    expect(forgejoCommit(commit).authors).toEqual([
      { login: "Ada Lovelace", name: "Ada Lovelace", avatarUrl: null },
    ]);
  }),
);
