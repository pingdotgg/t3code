import { WRAPPED_MODEL_NAMES_VERSION, type WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "@effect/vitest";

import { fillWrappedModelNames, isFinishedWrappedYear } from "./wrappedSavedNames.ts";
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
  // Kiro had a name from a catalog that is gone now, and DeepSeek had none yet.
  const saved = year({
    threads: ["kiro", "deepseek", "deleted"],
    models: [KIRO],
    prompts: [
      { t: 0, at: 10, f: "kiro", m: 0 },
      { t: 1, at: 20, f: "opencode" },
      { t: 2, at: 30, f: "kiro", m: 0 },
    ],
    tasks: [
      { t: 1, at: 40, from: 0 },
      { t: 2, at: 50, to: 0 },
    ],
    spend: {
      since: 1,
      items: [
        { t: 0, m: 0, d: "my-kiro", usd: 2 },
        { t: 1, d: "opencode", usd: 3 },
        { t: 2, m: 0, d: "my-kiro", usd: 4 },
      ],
      byDay: [],
    },
  });
  // The server no longer has the deleted thread or the Kiro catalog.
  const read = year({
    threads: ["deepseek", "kiro"],
    models: [DEEPSEEK],
    prompts: [
      { t: 1, at: 10, f: "other" },
      { t: 0, at: 20, f: "opencode", m: 0 },
    ],
    tasks: [{ t: 0, at: 40, to: 0 }],
    spend: {
      since: 1,
      items: [
        { t: 1, d: "my-kiro", usd: 2 },
        { t: 0, m: 0, d: "opencode", usd: 3 },
      ],
      byDay: [],
    },
    modelNames: WRAPPED_MODEL_NAMES_VERSION,
  });

  it("is read again until it has the current model names", () => {
    expect(isFinishedWrappedYear(saved)).toBe(false);
    expect(isFinishedWrappedYear(fillWrappedModelNames(saved, read))).toBe(true);
  });

  it("gains the new names and loses nothing the server no longer has", () => {
    expect(fillWrappedModelNames(saved, read)).toEqual({
      ...saved,
      models: [KIRO, DEEPSEEK],
      prompts: [saved.prompts[0], { t: 1, at: 20, f: "opencode", m: 1 }, saved.prompts[2]],
      tasks: [{ t: 1, at: 40, from: 0, to: 1 }, saved.tasks[1]],
      spend: {
        ...saved.spend,
        items: [
          { t: 0, m: 0, d: "my-kiro", usd: 2 },
          { t: 1, m: 1, d: "opencode", usd: 3 },
          { t: 2, m: 0, d: "my-kiro", usd: 4 },
        ],
      },
      modelNames: WRAPPED_MODEL_NAMES_VERSION,
    });
  });

  it("keeps unnamed spend that the new names do not add up to", () => {
    // The server has no rate any more for another model the $3 paid for.
    const cheaper = {
      ...read,
      spend: { ...read.spend!, items: [{ t: 0, m: 0, d: "opencode", usd: 1 }] },
    };

    expect(fillWrappedModelNames(saved, cheaper).spend).toEqual(saved.spend);
  });

  it("waits for a read with costs before it counts as named", () => {
    const { spend: _, ...withoutRates } = read;

    const filled = fillWrappedModelNames(saved, withoutRates);

    expect(filled.spend).toEqual(saved.spend);
    expect(isFinishedWrappedYear(filled)).toBe(false);
  });
});

it("names OpenCode Go models for a server from before Wrapped", () => {
  const { models, indexOf } = makeWrappedThreadModels([]);

  expect(indexOf("opencode", "opencode-go/deepseek-v4.1-flash-fast")).toBe(0);
  expect(indexOf("opencode", "opencode-go/kimi-k3")).toBe(1);
  expect(indexOf("opencode", "opencode-go/acme-internal")).toBeUndefined();
  expect(models).toEqual([
    { name: "DeepSeek V4.1 Flash", family: "opencode" },
    { name: "Kimi K3", family: "opencode" },
  ]);
});
