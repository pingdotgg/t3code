import { describe, expect, it } from "vite-plus/test";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  compatibleProviderOptionSelections,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionDescriptors,
  readCustomModelEntries,
  modelSelectionsEqual,
  pickModelSelection,
  withImplicitFastModeDefault,
  withReportedOptionValues,
  buildProviderOptionSelectionsFromDescriptors,
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentValue,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("moves an option that cannot run with the picked one to its nearest value", () => {
    const thinkingOff = [{ id: "thinking", value: false }];
    const descriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High", conflictsWith: thinkingOff },
          { id: "max", label: "Max", conflictsWith: thinkingOff },
        ],
      },
      { id: "thinking", label: "Thinking", type: "boolean" as const, currentValue: true },
    ];
    const max = { id: "effort", value: "max" };
    const both = [max, ...thinkingOff];
    expect(compatibleProviderOptionSelections(descriptors, both, [max])).toEqual([
      max,
      { id: "thinking", value: true },
    ]);
    expect(compatibleProviderOptionSelections(descriptors, both, thinkingOff)).toEqual([
      { id: "effort", value: "high" },
      ...thinkingOff,
    ]);
    expect(
      getProviderOptionDescriptors({
        caps: { optionDescriptors: descriptors },
        selections: both,
      }).map((descriptor) => descriptor.currentValue),
    ).toEqual(["max", true]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("getProviderOptionCurrentValue", () => {
  it("selects the catalog's Default choice when OpenCode reports its default variant", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "opencode/deepseek-v4.1-flash-free",
    };
    expect(
      getProviderOptionCurrentValue(
        {
          id: "variant",
          label: "Reasoning",
          type: "select",
          options: [
            { id: DEFAULT_VARIANT_CHOICE_ID, label: "Default" },
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          currentValue: DEFAULT_VARIANT_CHOICE_ID,
        },
        selection,
        { ...selection, options: [{ id: "variant", value: "default" }] },
      ),
    ).toBe(DEFAULT_VARIANT_CHOICE_ID);
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("withReportedOptionValues", () => {
  const instanceId = ProviderInstanceId.make("acp");
  const select = (id: string, currentValue: string, options: ReadonlyArray<string>) => ({
    id,
    label: id,
    type: "select" as const,
    options: options.map((value) => ({ id: value, label: value })),
    currentValue,
  });
  // The catalog holds what another thread's session last reported.
  const catalog = [
    select("mode", "auto", ["auto", "approve"]),
    { id: "web", label: "Web", type: "boolean" as const, currentValue: true },
    select("effort", "high", ["low", "high"]),
  ];
  const reported = {
    instanceId,
    model: "a",
    options: [
      { id: "mode", value: "approve" },
      { id: "web", value: false },
      { id: "effort", value: "retired" },
    ],
  };
  const written = (model: string, options: Array<{ id: string; value: string }> = []) =>
    buildProviderOptionSelectionsFromDescriptors(
      withReportedOptionValues(catalog, { instanceId, model, options }, reported),
    );

  it("writes the thread's own values for options it never picked", () => {
    expect(written("a")).toEqual([
      { id: "mode", value: "approve" },
      { id: "web", value: false },
      { id: "effort", value: "high" },
    ]);
  });

  it("leaves picked options and other models alone", () => {
    expect(written("a", [{ id: "mode", value: "auto" }])?.[0]).toEqual({
      id: "mode",
      value: "auto",
    });
    expect(written("b")?.[0]).toEqual({ id: "mode", value: "auto" });
  });
});
