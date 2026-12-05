import { describe, expect, it } from "vite-plus/test";

import { parseTanStackSourceRemote, tanStackSourceRepositoryPath } from "./tanStackSourceHosts.ts";

describe("tanStackSourceRepositoryPath", () => {
  it.each([
    ["acme/web", "acme/web"],
    ["@acme/web", "acme/web"],
    // Clients without this host's definition percent-encode the owner's `@`.
    ["%40acme/web", "acme/web"],
    ["/@acme/web.git/", "acme/web"],
    ["acme/web.private", "acme/web.private"],
    ["acme", null],
    ["acme/web/extra", null],
    ["acme/..", null],
  ])("reads %s as %s", (path, repository) => {
    expect(tanStackSourceRepositoryPath(path)).toBe(repository);
  });
});

describe("parseTanStackSourceRemote", () => {
  it.each([
    "https://source.tanstack.com/@tanstack/ai.git",
    "https://source.tanstack.com/tanstack/ai.git",
  ])("resolves the clone URL %s", (url) => {
    expect(parseTanStackSourceRemote(url)).toEqual({
      host: "source.tanstack.com",
      repository: "tanstack/ai",
    });
  });
});
