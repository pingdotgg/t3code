import { describe, expect, it } from "@effect/vitest";

import {
  latestThreadEnvironmentIds,
  linkedThreadDraftAction,
  promptLinkNotice,
  promptLinkScratchEnvironmentId,
  promptLinkSearchFromParams,
  promptLinkSearchFromQuery,
  stepPendingPromptLink,
  withoutPromptLinkParams,
} from "./prompt-link-model.ts";

describe("prompt-link-model", () => {
  it("extracts and strips prompt link params", () => {
    expect(
      promptLinkSearchFromParams({
        prompt: "Review this",
        repo: "pingdotgg/t3code",
        extra: "ignored",
      }),
    ).toBe("prompt=Review+this&repo=pingdotgg%2Ft3code");
    expect(
      promptLinkSearchFromQuery(new URLSearchParams("prompt=Hi&pr=pingdotgg/t3code/12&foo=bar")),
    ).toBe("prompt=Hi&pr=pingdotgg%2Ft3code%2F12");
    expect(withoutPromptLinkParams({ prompt: "Hi", repo: "a/b", keep: 1 })).toEqual({ keep: 1 });
  });

  it("builds security and fallback notices", () => {
    expect(promptLinkNotice({ hiddenCharacters: 0 })).toContain("came from a link");
    expect(
      promptLinkNotice({ hiddenCharacters: 2, modelUnavailable: true, pullRequestUnavailable: 9 }),
    ).toContain("hidden characters");
    expect(promptLinkNotice({ hiddenCharacters: 0, modelUnavailable: true })).toContain(
      "requested model is not available",
    );
    expect(promptLinkNotice({ hiddenCharacters: 0, pullRequestUnavailable: 42 })).toContain("#42");
  });

  it("decides whether to fill, keep, or ask before replacing a thread draft", () => {
    expect(linkedThreadDraftAction("   ", "Hello", false)).toBe("fill");
    expect(linkedThreadDraftAction("Hello", "Hello", false)).toBe("keep");
    expect(linkedThreadDraftAction("Existing draft", "Hello", false)).toBe("ask");
    expect(linkedThreadDraftAction("", "Hello", true)).toBe("ask");
    expect(linkedThreadDraftAction("Hello", "Hello", true)).toBe("ask");
  });

  it("orders scratch environments by most recent thread activity", () => {
    const order = latestThreadEnvironmentIds([
      { environmentId: "env-a", updatedAt: "2026-01-01T00:00:00Z" },
      { environmentId: "env-b", updatedAt: "2026-01-03T00:00:00Z" },
      { environmentId: "env-a", updatedAt: "2026-01-02T00:00:00Z" },
    ]);
    expect(order).toEqual(["env-b", "env-a"]);
    expect(promptLinkScratchEnvironmentId(order, ["env-a", "env-c"])).toBe("env-a");
    expect(promptLinkScratchEnvironmentId([], ["env-c"])).toBe("env-c");
  });

  it("advances pending prompt links only while the target screen stays on stack", () => {
    expect(stepPendingPromptLink("p", { screenOnStack: false, ready: false })).toEqual({
      pending: null,
      resolve: null,
    });
    expect(stepPendingPromptLink("p", { screenOnStack: true, ready: false })).toEqual({
      pending: "p",
      resolve: null,
    });
    expect(stepPendingPromptLink("p", { screenOnStack: true, ready: true })).toEqual({
      pending: null,
      resolve: "p",
    });
  });
});
