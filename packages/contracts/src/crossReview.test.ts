import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { CrossReviewLoopConfig, crossReviewersFor } from "./crossReview.ts";
import { ServerProvider } from "./server.ts";

const decodeProvider = Schema.decodeSync(ServerProvider);
const decodeLoopConfig = Schema.decodeUnknownSync(CrossReviewLoopConfig);

const provider = (instanceId: string, driver: string, ready = true) =>
  decodeProvider({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: ready ? "ready" : "error",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-10T00:00:00.000Z",
    models: [
      { slug: `${instanceId}-small`, name: "Small", isCustom: false, capabilities: null },
      {
        slug: `${instanceId}-default`,
        name: "Default",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  });

const providers = [
  provider("claudeAgent", "claudeAgent"),
  provider("codex", "codex"),
  provider("codex_work", "codex"),
  provider("antigravity", "antigravity", false),
];
const claude = { instanceId: providers[0]!.instanceId, model: "claudeAgent-default" };
const workLow = {
  instanceId: providers[2]!.instanceId,
  model: "codex_work-small",
  options: [{ id: "reasoningEffort", value: "low" }],
};

describe("crossReviewersFor", () => {
  it("picks each other ready kind of provider once, with its default model", () => {
    expect(crossReviewersFor(providers, claude, [])).toEqual([
      { instanceId: "codex", model: "codex-default" },
    ]);
  });

  it("uses the model and options saved for a kind, from whichever account they name", () => {
    expect(crossReviewersFor(providers, claude, [workLow])).toEqual([workLow]);
  });

  it("leaves out the thread's own kind even when it has saved choices", () => {
    const codexThread = { instanceId: providers[1]!.instanceId, model: "codex-default" };
    expect(crossReviewersFor(providers, codexThread, [workLow, claude])).toEqual([claude]);
  });
});

describe("CrossReviewLoopConfig", () => {
  it("reads a loop saved before full audits as a review of changes", () => {
    const config = decodeLoopConfig({
      reviewers: [{ instanceId: "codex", model: "gpt-5" }],
      maxRounds: 2,
      askEachStep: true,
      files: "off",
      folder: "docs/reviews",
    });
    expect(config.scope).toBe("changes");
    expect(config.focus).toBeUndefined();
  });
});
