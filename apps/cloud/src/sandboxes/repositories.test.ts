import { expect, it } from "vite-plus/test";

import { isAllowedRepo, parseRepoUrl } from "./repositories.ts";

it("takes only plain https addresses, in the form that is compared", () => {
  expect(parseRepoUrl("https://GitHub.com/acme/x/../web.git")).toBe(
    "https://github.com/acme/web.git",
  );
  expect(parseRepoUrl("https://dev.azure.com/acme/My%20Project/_git/web")).toBeDefined();
  for (const refused of [
    "http://github.com/acme/web",
    "git@github.com:acme/web.git",
    "file:///etc/passwd",
    "ext::sh -c id",
    "https://token@github.com/acme/web",
    "https://github.com/acme/web?ref=x",
    "https://github.com/acme/web#x",
    "https://github.com/acme/%2e%2e%2fevil/web",
    "https://github.com/acme/x%2F..%2F..%2Fevil",
    "https://github.com/acme/%252e%252e/evil",
  ]) {
    expect(parseRepoUrl(refused), refused).toBeUndefined();
  }
});

it("allows a repository at or under an address of the list, and no neighbour of it", () => {
  const config = { allowedRepos: ["https://github.com/acme", "https://git.test/team/web/"] };
  const allowed = (text: string) => isAllowedRepo(parseRepoUrl(text)!, config);
  expect(allowed("https://github.com/acme/web")).toBe(true);
  expect(allowed("https://git.test/team/web")).toBe(true);
  expect(allowed("https://git.test/team/web.git")).toBe(true);
  expect(allowed("https://github.com/acme-evil/web")).toBe(false);
  expect(allowed("https://github.com.evil.test/acme/web")).toBe(false);
  expect(allowed("https://github.com/acme/../evil/web")).toBe(false);
  expect(allowed("https://git.test/team/web-secrets")).toBe(false);
  expect(isAllowedRepo("https://anywhere.test/x", {})).toBe(true);
});
