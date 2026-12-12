import { describe, expect, it } from "vite-plus/test";

import {
  applyGitHubQuerySuggestion,
  getGitHubQuerySuggestions,
  parseGitHubQualifier,
  tokenizeGitHubQuery,
  type GitHubQueryAutocompleteContext,
} from "./issueRawQuerySyntax";

const CONTEXT: GitHubQueryAutocompleteContext = {
  repos: ["octocat/widgets", "globex/app", "acme/web", "acme/web-site"],
  owners: ["octocat", "globex", "acme"],
  users: ["octocat", "alice", "bobby"],
  labels: [
    { name: "debug", color: "ededed" },
    { name: "bug", color: "d73a4a" },
    { name: "good first issue", color: "7057ff" },
  ],
};

function significantTokens(query: string) {
  return tokenizeGitHubQuery(query)
    .filter((token) => token.kind !== "whitespace")
    .map((token) => `${token.kind} ${token.raw}`);
}

describe("tokenizeGitHubQuery", () => {
  it.each([
    [
      "(repo:vuejs/router OR repo:vuejs/pinia) sort:updated",
      [
        "paren (",
        "qualifier repo:vuejs/router",
        "operator OR",
        "qualifier repo:vuejs/pinia",
        "paren )",
        "qualifier sort:updated",
      ],
    ],
    [
      '((-label:"good (first) issue") AND NOT crash)',
      [
        "paren (",
        "paren (",
        'qualifier -label:"good (first) issue"',
        "paren )",
        "operator AND",
        "operator NOT",
        "text crash",
        "paren )",
      ],
    ],
    ["-(user:octocat)", ["operator -", "paren (", "qualifier user:octocat", "paren )"]],
    ["-()", ["operator -", "paren (", "paren )"]],
    ["label:(bug", ["qualifier label:", "paren (", "text bug"]],
    [
      "(useStore() label:area(ui))",
      ["paren (", "text useStore()", "qualifier label:area(ui)", "paren )"],
    ],
    ['or ORDER "OR" "a (b" -', ["text or", "text ORDER", 'text "OR"', 'text "a (b"', "text -"]],
    ['label:"open (quote', ['qualifier label:"open (quote']],
  ])("separates groups and operators losslessly in %s", (query, expected) => {
    const tokens = tokenizeGitHubQuery(query);
    expect(tokens.map((token) => token.raw).join("")).toBe(query);
    expect(tokens.map((token) => query.slice(token.start, token.end))).toEqual(
      tokens.map((token) => token.raw),
    );
    expect(significantTokens(query)).toEqual(expected);
  });

  it("tokenizes qualifiers, negations, quoted values, and whitespace losslessly", () => {
    const query =
      'is:issue archived:false -label:"good first issue" user:octocat plain sort:updated-desc';
    const tokens = tokenizeGitHubQuery(query);
    expect(tokens.map((token) => token.raw).join("")).toBe(query);
    expect(
      tokens
        .filter((token) => token.kind !== "whitespace")
        .map((token) =>
          token.kind === "qualifier"
            ? [token.key, token.value, token.negated]
            : ["text", token.raw, false],
        ),
    ).toEqual([
      ["is", "issue", false],
      ["archived", "false", false],
      ["label", '"good first issue"', true],
      ["user", "octocat", false],
      ["text", "plain", false],
      ["sort", "updated-desc", false],
    ]);
  });
});

describe("parseGitHubQualifier", () => {
  it("keeps a spaced suggestion label as one value", () => {
    expect(parseGitHubQualifier("label:help wanted")).toEqual({
      negated: false,
      key: "label",
      value: "help wanted",
    });
    expect(parseGitHubQualifier("-label:bug: pending (triage)")).toEqual({
      negated: true,
      key: "label",
      value: "bug: pending (triage)",
    });
    expect(parseGitHubQualifier("help wanted")).toBeNull();
  });
});

describe("getGitHubQuerySuggestions", () => {
  it("completes inside groups without swallowing parens", () => {
    expect(getGitHubQuerySuggestions("(", 1, CONTEXT).suggestions[0]?.label).toBe("is:");
    expect(getGitHubQuerySuggestions("(re", 3, CONTEXT).suggestions[0]?.label).toBe("repo:");

    const query = "(repo:widg)";
    const result = getGitHubQuerySuggestions(query, 10, CONTEXT);
    expect(result.suggestions.map((item) => item.label)).toEqual(["repo:octocat/widgets"]);
    expect(applyGitHubQuerySuggestion(query, result, result.suggestions[0]!)).toEqual({
      value: "(repo:octocat/widgets)",
      caret: 21,
    });
  });

  it("stays closed right after a group or a boolean operator", () => {
    for (const query of ["(repo:acme/web)", "is:issue OR"]) {
      expect(getGitHubQuerySuggestions(query, query.length, CONTEXT).suggestions).toEqual([]);
    }
  });

  it("quotes label values containing parens", () => {
    const context = { ...CONTEXT, labels: [{ name: "area(ui)", color: null }] };
    expect(getGitHubQuerySuggestions("label:", 6, context).suggestions[0]).toMatchObject({
      label: "label:area(ui)",
      insertText: 'label:"area(ui)" ',
    });
  });

  it("suggests qualifier keys and chains into value suggestions on apply", () => {
    const first = getGitHubQuerySuggestions("is:issue ar", 11, CONTEXT);
    expect(first.activeToken).toBe(true);
    expect(first.suggestions[0]?.label).toBe("archived:");
    expect(first.suggestions[0]?.continuesValue).toBe(true);

    const afterKey = applyGitHubQuerySuggestion("is:issue ar", first, first.suggestions[0]!);
    expect(afterKey).toEqual({ value: "is:issue archived:", caret: 18 });

    const second = getGitHubQuerySuggestions(afterKey.value, afterKey.caret, CONTEXT);
    expect(second.suggestions.map((item) => item.label)).toEqual([
      "archived:false",
      "archived:true",
    ]);

    const afterValue = applyGitHubQuerySuggestion(afterKey.value, second, second.suggestions[0]!);
    expect(afterValue).toEqual({ value: "is:issue archived:false ", caret: 24 });
  });

  it("suggests dynamic context, ranks prefix ahead of substring, and quotes spaced labels", () => {
    expect(
      getGitHubQuerySuggestions("org:glob", 8, CONTEXT).suggestions.map((s) => s.label),
    ).toEqual(["org:globex"]);
    expect(getGitHubQuerySuggestions("user:", 5, CONTEXT).suggestions.map((s) => s.label)).toEqual(
      expect.arrayContaining(["user:@me", "user:octocat"]),
    );
    expect(
      getGitHubQuerySuggestions("repo:widg", 9, CONTEXT).suggestions.map((s) => s.label),
    ).toEqual(["repo:octocat/widgets"]);
    expect(
      getGitHubQuerySuggestions("label:bu", 8, CONTEXT).suggestions.map((s) => s.label),
    ).toEqual(["label:bug", "label:debug"]);
    expect(getGitHubQuerySuggestions("-label:good", 11, CONTEXT).suggestions[0]).toMatchObject({
      label: "-label:good first issue",
      insertText: '-label:"good first issue" ',
      color: "7057ff",
    });
  });

  it("dismisses when any candidate matches the typed value exactly, including quoted values", () => {
    for (const complete of [
      "archived:false",
      "sort:updated-desc",
      "comments:0",
      "repo:acme/web",
      "label:bug",
      'label:"good first issue"',
    ]) {
      expect(getGitHubQuerySuggestions(complete, complete.length, CONTEXT).suggestions).toEqual([]);
    }
    const unclosed = 'label:"good first issue';
    expect(
      getGitHubQuerySuggestions(unclosed, unclosed.length, CONTEXT).suggestions.map((s) => s.label),
    ).toEqual(["label:good first issue"]);
  });

  it("avoids doubling spaces when replacing a token before existing whitespace", () => {
    const result = getGitHubQuerySuggestions("org: sort:updated-desc", 4, CONTEXT);
    const applied = applyGitHubQuerySuggestion(
      "org: sort:updated-desc",
      result,
      result.suggestions.find((item) => item.label === "org:globex")!,
    );
    expect(applied).toEqual({ value: "org:globex sort:updated-desc", caret: 10 });
  });
});
