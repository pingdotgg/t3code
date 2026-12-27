import { WRAPPED_MODEL_NAMES_VERSION, type WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "@effect/vitest";

import { isFinishedWrappedYear, refreshWrappedYear } from "./wrappedSavedNames.ts";
import { makeWrappedThreadModels } from "./wrappedThreadHistory.ts";

const year = (history: Partial<WrappedHistory>): WrappedHistory => ({
  threads: [],
  models: [],
  prompts: [],
  settled: [],
  turns: [],
  tasks: [],
  namesRetired: 1,
  ...history,
});

const KIRO = { name: "Kiro", family: "kiro" } as const;
const DEEPSEEK = { name: "DeepSeek V4.1 Flash", family: "opencode" } as const;

describe("a saved Wrapped year", () => {
  const spend = { since: 1, items: [{ t: 0, d: "kiro", usd: 2 }], byDay: [] };

  it("is read again until it has the current model names", () => {
    expect(isFinishedWrappedYear(year({ spend }))).toBe(false);
    expect(isFinishedWrappedYear(year({ spend, modelNames: WRAPPED_MODEL_NAMES_VERSION }))).toBe(
      true,
    );
  });

  it("is kept when a new read has no costs", () => {
    const saved = year({ spend });

    expect(refreshWrappedYear(year({ modelNames: WRAPPED_MODEL_NAMES_VERSION }), saved)).toBe(
      saved,
    );
  });

  it("keeps the names of a provider removed since, beside the names the new read adds", () => {
    // The saved year named Kiro from a catalog that is gone now. Its DeepSeek prompt had no name.
    const saved = year({
      threads: ["kiro-thread", "deepseek-thread"],
      models: [KIRO],
      prompts: [
        { t: 0, at: 10, f: "kiro", m: 0 },
        { t: 1, at: 20, f: "opencode" },
      ],
      tasks: [{ t: 0, at: 30, to: 0 }],
      spend: { since: 1, items: [{ t: 0, m: 0, d: "my-kiro", usd: 2 }], byDay: [] },
    });
    const read = year({
      threads: ["deepseek-thread", "kiro-thread"],
      models: [DEEPSEEK],
      prompts: [
        { t: 1, at: 10, f: "other" },
        { t: 0, at: 20, f: "opencode", m: 0 },
      ],
      tasks: [{ t: 1, at: 30 }],
      spend: { since: 1, items: [{ t: 1, d: "my-kiro", usd: 2 }], byDay: [] },
      modelNames: WRAPPED_MODEL_NAMES_VERSION,
    });

    expect(refreshWrappedYear(read, saved)).toEqual({
      ...read,
      models: [DEEPSEEK, KIRO],
      prompts: [
        { t: 1, at: 10, f: "kiro", m: 1 },
        { t: 0, at: 20, f: "opencode", m: 0 },
      ],
      tasks: [{ t: 1, at: 30, to: 1 }],
      spend: { since: 1, items: [{ t: 1, m: 1, d: "my-kiro", usd: 2 }], byDay: [] },
    });
  });

  it("leaves spend unnamed when the saved year had more than its one name for it", () => {
    const saved = year({
      threads: ["thread"],
      models: [KIRO],
      spend: {
        since: 1,
        items: [
          { t: 0, d: "pi", usd: 1 },
          { t: 0, m: 0, d: "pi", usd: 1 },
        ],
      },
    });
    const read = year({
      threads: ["thread"],
      spend: { since: 1, items: [{ t: 0, d: "pi", usd: 2 }] },
    });

    expect(refreshWrappedYear(read, saved).spend?.items).toEqual([{ t: 0, d: "pi", usd: 2 }]);
  });
});

it("names DeepSeek on OpenCode Go for a server from before Wrapped", () => {
  const { models, indexOf } = makeWrappedThreadModels([]);

  expect(indexOf("opencode", "opencode-go/deepseek-v4.1-flash-fast")).toBe(0);
  expect(indexOf("opencode", "opencode-go/acme-internal")).toBeUndefined();
  expect(models).toEqual([{ name: "DeepSeek V4.1 Flash", family: "opencode" }]);
});
