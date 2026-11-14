import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { buildNewThreadLink, parseNewThreadLink, parseThreadLinkPrompt, promptLinkAppPath, promptLinkDeepLink, sanitizeLinkedPrompt, withoutPromptLinkParams } from "./promptLinks.ts";
import { hostedThreadLink } from "./threadLinks.ts";

describe("sanitizeLinkedPrompt", () => {
  it("removes characters a reader cannot see and counts them", () => {
    const tagged = "rate me" + String.fromCodePoint(0xe0041, 0xe0042);
    expect(sanitizeLinkedPrompt(`a\u200Bb\u202Ec\uFEFF${tagged}`)).toEqual({
      text: "abcrate me",
      hiddenCharacters: 5,
    });
    expect(sanitizeLinkedPrompt("a\u2028b\u2029c")).toEqual({
      text: "a\nb\nc",
      hiddenCharacters: 0,
    });
  });
  it("keeps the first line's indentation of a multiline prompt", () => {
    expect(sanitizeLinkedPrompt('\n    if ready:\n        print("go")\n')).toEqual({
      text: '    if ready:\n        print("go")',
      hiddenCharacters: 0,
    });
    expect(sanitizeLinkedPrompt("  Rate me  ").text).toBe("Rate me");
  });


  it("keeps emoji sequences intact", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const heart = "\u2764\uFE0F";
    expect(sanitizeLinkedPrompt(`${family} ${heart}`)).toEqual({
      text: `${family} ${heart}`,
      hiddenCharacters: 0,
    });
    expect(sanitizeLinkedPrompt("a\u200Db").hiddenCharacters).toBe(1);
    expect(sanitizeLinkedPrompt("\u{1F468}\u200D").hiddenCharacters).toBe(1);
    expect(sanitizeLinkedPrompt("\u{20000}\u200D\u{20001}").hiddenCharacters).toBe(1);
  });
});

describe("parseNewThreadLink", () => {
  it("reads a shared prompt with its optional repository and model", () => {
    const result = parseNewThreadLink(
      "?prompt=Rate+me&repo=https://github.com/pingdotgg/t3code.git&provider=Codex&model=gpt-5",
    );
    expect(result).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Rate me", hiddenCharacters: 0 },
        repository: { owner: "pingdotgg", name: "t3code" },
        provider: "codex",
        model: "gpt-5",
      },
    });
    for (const repo of [
      "https://github.com/octocat/Hello-World?tab=readme-ov-file",
      "https://github.com/octocat/Hello-World/?tab=readme-ov-file#readme",
      "https://github.com/octocat/Hello-World#readme",
    ]) {
      const link = parseNewThreadLink(new URLSearchParams({ prompt: "x", repo }).toString());
      expect(link.ok && link.value.kind === "new" && link.value.repository).toEqual({
        owner: "octocat",
        name: "Hello-World",
      });
    }
  });

  it("reads a pull request link, whose prompt is optional", () => {
    for (const pr of [
      "ashutoshpw/t2code/42",
      "ashutoshpw/t2code%2342",
      "https://github.com/ashutoshpw/t2code/pull/42/files",
    ]) {
      expect(parseNewThreadLink(`?pr=${pr}`)).toEqual({
        ok: true,
        value: {
          kind: "pull-request",
          pullRequest: { owner: "ashutoshpw", name: "t2code", number: 42 },
          prompt: null,
        },
      });
    }
  });

  it("reads a shared prompt with its optional model", () => {
    expect(
      parseNewThreadLink("?prompt=Rate+me&provider=Codex&model=gpt-5", noSourceControl),
    ).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Rate me", hiddenCharacters: 0 },
        repository: null,
        provider: "codex",
        model: "gpt-5",
      },
    });
  });
  it("expands GitHub short forms and reads full URLs as written", () => {
    const seen: Array<string> = [];
    const recording: PromptLinkSourceControl = {
      repository: (url) => (seen.push(url), null),
      pullRequest: (url) => (seen.push(url), null),
    };
    for (const search of [
      "?prompt=x&repo=octocat/Hello-World.git",
      "?prompt=x&repo=mona_acme/tool",
      "?prompt=x&repo=https://bitbucket.org/a/b",
      "?pr=octocat/Hello-World/4",
      "?pr=octocat/Hello-World%234",
      "?pr=mona_acme/tool%2342",
      "?pr=https://bitbucket.org/a/b/pull-requests/4",
    ]) {
      parseNewThreadLink(search, recording);
    }
    expect(seen).toEqual([
      "https://github.com/octocat/Hello-World",
      "https://github.com/mona_acme/tool",
      "https://bitbucket.org/a/b",
      "https://github.com/octocat/Hello-World/pull/4",
      "https://github.com/octocat/Hello-World/pull/4",
      "https://github.com/mona_acme/tool/pull/42",
      "https://bitbucket.org/a/b/pull-requests/4",
    ]);
  });


  it("refuses links it cannot open safely", () => {
    expect(parseNewThreadLink("?repo=a/b").ok).toBe(false);
    expect(parseNewThreadLink("?prompt=%E2%80%8B").ok).toBe(false);
    expect(parseThreadLinkPrompt("?prompt=%E2%80%8B").ok).toBe(false);
    expect(parseNewThreadLink("?prompt=x&repo=a/b", noSourceControl).ok).toBe(false);
    expect(parseNewThreadLink("?pr=a/b/1", noSourceControl).ok).toBe(false);
    expect(parseNewThreadLink(`?prompt=${"x".repeat(8_001)}`, noSourceControl).ok).toBe(false);
    const acceptAll: PromptLinkSourceControl = {
      ...noSourceControl,
      repository: (url) => ({ host: "github.com", path: "a/b", url }),
    };
    for (const owner of ["_foo", "foo_", "a".repeat(40)]) {
      expect(parseNewThreadLink(`?prompt=x&repo=${owner}/tool`, acceptAll).ok, owner).toBe(false);
    }
  });
});
describe("promptLinkRepositoryName", () => {
  it("names a repository off GitHub with its host", () => {
    const repository = (host: string) => ({ host, path: "a/b", url: `https://${host}/a/b` });
    expect(promptLinkRepositoryName(repository("github.com"))).toBe("a/b");
    expect(promptLinkRepositoryName(repository("bitbucket.org"))).toBe("bitbucket.org/a/b");
  });
});


describe("thread links", () => {
  it("reads the prompt and leaves other parameters in place", () => {
    expect(parseThreadLinkPrompt("?prompt=Fix+it")).toEqual({
      ok: true,
      value: { text: "Fix it", hiddenCharacters: 0 },
    });
    expect(parseThreadLinkPrompt("?panel=diff")).toEqual({ ok: true, value: null });
    expect(withoutPromptLinkParams("?prompt=x&panel=diff")).toBe("?panel=diff");
  });
});

describe("link round trips", () => {
  it("builds a link that parses back to the same prompt", () => {
    const link = buildNewThreadLink({
      prompt: "Swear count & rating?",
      repository: { owner: "ashutoshpw", name: "t2code" },
      provider: "claudeAgent",
      model: "opus",
    });
    const path = promptLinkAppPath(link);
    expect(path).toBe(new URL(link).pathname + new URL(link).search);
    const parsed = parseNewThreadLink(new URL(link).search);
    expect(parsed.ok && parsed.value.kind === "new" && parsed.value.prompt.text).toBe(
      "Swear count & rating?",
    );
  });

  it("opens a copied thread link in the app at that thread", () => {
    const link = hostedThreadLink({
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("mcp:1"),
    });
    const path = promptLinkAppPath(link);
    expect(path).toBe("/env-1/mcp%3A1");
    const deepLink = promptLinkDeepLink(path!);
    expect(deepLink).toBe("t2code://threads/env-1/mcp%3A1");
    expect(promptLinkAppPath(deepLink)).toBe(path);
  });

  it("maps app scheme and hosted links to in-app paths, and nothing else", () => {
    expect(promptLinkAppPath("t2code://new?prompt=hi")).toBe("/new?prompt=hi");
    expect(promptLinkAppPath("t2code-dev://threads/env-1/thread-1")).toBe("/env-1/thread-1");
    expect(promptLinkAppPath("https://app.t2.codes/env-1/thread-1?prompt=go")).toBe(
      "/env-1/thread-1?prompt=go",
    );
    expect(promptLinkAppPath("https://app.t2.codes/threads/env-1/thread-1")).toBe(
      "/env-1/thread-1",
    );
    expect(promptLinkAppPath("https://app.t2.codes/threads/env-1/thread-1?prompt=go")).toBe(
      "/env-1/thread-1?prompt=go",
    );
    // The web app's own thread route, reloaded, is no link.
    expect(promptLinkAppPath("https://app.t2.codes/env-1/thread-1")).toBeNull();
    expect(promptLinkAppPath("https://app.t2.codes/threads/env-1")).toBeNull();
    expect(promptLinkAppPath("https://app.t2.codes/settings/general")).toBeNull();
    expect(promptLinkAppPath("https://evil.test/new?prompt=hi")).toBeNull();
    expect(promptLinkAppPath("t2code://app/index.html")).toBeNull();
  });

  it("normalizes a trailing slash on hosted new-thread prompt links", () => {
    expect(promptLinkAppPath("https://app.t2.codes/new/?prompt=hi")).toBe("/new?prompt=hi");
  });

  it("maps links in browsers without URL.canParse, such as Safari before 17", () => {
    const canParse = URL.canParse;
    Reflect.deleteProperty(URL, "canParse");
    try {
      expect(promptLinkAppPath("https://app.t3.codes/new?prompt=hi")).toBe("/new?prompt=hi");
      expect(promptLinkAppPath("https://app.t3.codes/")).toBeNull();
      expect(promptLinkAppPath("not a url")).toBeNull();
    } finally {
      URL.canParse = canParse;
    }
  });
});
