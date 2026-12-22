import { SourceControlProviderKind, type SourceControlListedRepository } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { filterRepositories, newRepositoryName, typedRepository } from "./repositories.ts";

const repository = (
  nameWithOwner: string,
  description: string | null = null,
): SourceControlListedRepository => ({
  provider: SourceControlProviderKind.make("github"),
  nameWithOwner,
  url: `https://github.com/${nameWithOwner}`,
  sshUrl: `git@github.com:${nameWithOwner}.git`,
  description,
  isPrivate: false,
  updatedAt: null,
});

describe("typedRepository", () => {
  it.each([
    ["octo/hello", { kind: "github", nameWithOwner: "octo/hello" }],
    ["https://github.com/octo/hello", { kind: "github", nameWithOwner: "octo/hello" }],
    ["https://github.com/octo/hello/tree/main", { kind: "github", nameWithOwner: "octo/hello" }],
    ["git@github.com:octo/hello.git", { kind: "github", nameWithOwner: "octo/hello" }],
    ["hello", null],
    ["octo/", null],
    ["octo/hello world", null],
  ])("reads %s", (input, expected) => {
    expect(typedRepository(input)).toEqual(expected);
  });

  it("keeps a repository on another host as its URL", () => {
    expect(typedRepository("https://gitlab.com/group/team/app.git")).toMatchObject({
      kind: "url",
      label: "gitlab.com/group/team/app",
    });
  });
});

describe("filterRepositories", () => {
  const list = [
    repository("octo/notes", "Everything about parsers"),
    repository("octo/parser"),
    repository("acme/parser-tools"),
  ];

  it("puts name matches before description matches and keeps the order otherwise", () => {
    expect(filterRepositories(list, "parser").map((entry) => entry.nameWithOwner)).toEqual([
      "octo/parser",
      "acme/parser-tools",
      "octo/notes",
    ]);
  });

  it("finds a listed repository from its pasted URL", () => {
    expect(
      filterRepositories(list, "https://github.com/acme/parser-tools").map(
        (entry) => entry.nameWithOwner,
      ),
    ).toEqual(["acme/parser-tools"]);
  });
});

it.each([
  ["My new app", "My-new-app"],
  ["  Café.js ", "Cafe.js"],
  ["demo.git", "demo"],
  ["…", ""],
  ["..", ""],
])("names a repository created from %j %j", (input, expected) => {
  expect(newRepositoryName(input)).toBe(expected);
});
