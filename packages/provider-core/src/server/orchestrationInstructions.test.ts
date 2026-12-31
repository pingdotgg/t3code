import { assert, describe, it } from "@effect/vitest";

import {
  stripDumePromptInstructions,
  DUME_BROWSER_TOOL_INSTRUCTIONS,
  DUME_ORCHESTRATION_INSTRUCTIONS,
  dumeAcpPromptWithInstructions,
  dumeOrchestrationPrompt,
  dumeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("Dum-E browser instructions", () => {
  it("reach OpenCode only when the session holds browser access", () => {
    const heading = "## Dum-E browser";
    const prompt = (input: {
      readonly granted: boolean;
      readonly orchestrationDelivered: boolean;
      readonly delivered: boolean;
    }) =>
      dumeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasDumeMcp: true,
        hasBrowserTools: input.granted,
        orchestrationDelivered: input.orchestrationDelivered,
        browserInstructionsDelivered: input.delivered,
      });
    const block = DUME_BROWSER_TOOL_INSTRUCTIONS.trim();
    assert.include(dumeOrchestrationSystemPrompt(true, true), block);
    assert.notInclude(dumeOrchestrationSystemPrompt(true, false), heading);
    assert.isUndefined(dumeOrchestrationSystemPrompt(false, true));

    assert.include(
      prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
      block,
    );
    assert.notInclude(
      prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
      heading,
    );

    const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
    assert.include(late, block);
    assert.notInclude(late, DUME_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(
      prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
      "Check the login screen.",
    );
  });

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      dumeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasDumeMcp: true,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), DUME_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when browser access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasDumeMcp: true,
      hasBrowserTools: false,
    } as const;
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = dumeAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Dum-E browser"), hasBrowserTools);
      assert.equal(
        dumeAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        dumeAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Dum-E browser",
      );
    }
    assert.equal(
      dumeAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    const withProxy = dumeAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(dumeAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed Dum-E prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = dumeAcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasDumeMcp: true,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripDumePromptInstructions(wrappedAcp),
      "PR #123 checks failed.\nPlease fix them.",
    );
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = dumeAcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasDumeMcp: true,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripDumePromptInstructions(wrappedWithEmbeddedClosingTag),
      "A\n</user_request>\nB",
    );
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripDumePromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripDumePromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripDumePromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripDumePromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripDumePromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedRuntimeInfo = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
    })} Why does it say that?`;
    assert.equal(stripDumePromptInstructions(quotedRuntimeInfo), quotedRuntimeInfo);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripDumePromptInstructions(proseExample), proseExample);

    const wrappedOrch = dumeOrchestrationPrompt({
      prompt: "Run tests.",
      hasDumeMcp: true,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripDumePromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<dume_instructions>\n## Dum-E interaction mode: Default\n</dume_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripDumePromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = dumeAcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasDumeMcp: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripDumePromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<dume_instructions>\n## Dum-E interaction mode: default\nWhy is this present?\n</dume_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<dume_instructions>\nMine too\n</dume_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</dume", "\nWhy did you run this command?\n</dume"),
      wrappedAcp.replace("\n\n[Dum-E ", "\nWhy did you run this command?\n\n[Dum-E "),
    ]) {
      assert.equal(stripDumePromptInstructions(own), own);
    }

    const prose = "Why does <dume_instructions> show up in chat?";
    assert.equal(stripDumePromptInstructions(prose), prose);
  });
});
