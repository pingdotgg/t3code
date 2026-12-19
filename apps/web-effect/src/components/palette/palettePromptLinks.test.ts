import { assert, it } from "@effect/vitest";

import { promptLinksOf } from "./palettePromptLinks.ts";

const promptOf = (link: string | null | undefined) =>
  link == null ? null : new URL(link).searchParams.get("prompt");

it("a prompt link keeps the first line's indentation, as apps/web", () => {
  const links = promptLinksOf({
    draft: '\n    if ready:\n        print("go")\n',
    repositoryIdentity: null,
    provider: null,
    model: "gpt-5",
  });
  assert.strictEqual(promptOf(links?.plain), '    if ready:\n        print("go")');
});

it("a project on Bitbucket links its repository by URL, as apps/web", () => {
  const links = promptLinksOf({
    draft: "Fix the build",
    repositoryIdentity: {
      canonicalKey: "bitbucket.org/acme/widgets",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://bitbucket.org/acme/widgets.git",
      },
    },
    provider: "codex",
    model: "gpt-5",
  });
  const repo =
    links?.withContext == null ? null : new URL(links.withContext).searchParams.get("repo");
  assert.strictEqual(repo, "https://bitbucket.org/acme/widgets");
});
