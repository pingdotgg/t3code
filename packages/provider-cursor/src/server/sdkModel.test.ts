import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  cursorContextWindowTokens,
  cursorSdkModelSelection,
  cursorSdkReasoningEffort,
} from "./sdkModel.ts";
import { buildCursorDiscoveredModelsFromSdk } from "./status.ts";

const instanceId = ProviderInstanceId.make("cursor");
const models = buildCursorDiscoveredModelsFromSdk([
  {
    id: "grok-4.5",
    displayName: "Grok 4.5",
    parameters: [
      {
        id: "effort",
        displayName: "Effort",
        values: [{ value: "low" }, { value: "medium" }, { value: "high" }],
      },
      { id: "fast", displayName: "Fast", values: [{ value: "false" }, { value: "true" }] },
    ],
    variants: [
      {
        displayName: "Grok 4.5 High Fast",
        isDefault: true,
        params: [
          { id: "effort", value: "high" },
          { id: "fast", value: "true" },
        ],
      },
    ],
  },
]);

describe("cursorSdkModelSelection", () => {
  it.each([
    {
      name: "fills unset catalog parameters and keeps Fast off",
      options: undefined,
      params: [
        { id: "effort", value: "high" },
        { id: "fast", value: "false" },
      ],
    },
    {
      name: "keeps explicit options",
      options: [
        { id: "effort", value: "low" },
        { id: "fastMode", value: true },
      ],
      params: [
        { id: "effort", value: "low" },
        { id: "fast", value: "true" },
      ],
    },
  ])("$name", ({ options, params }) => {
    const selection = cursorSdkModelSelection(
      { instanceId, model: "grok-4.5", ...(options === undefined ? {} : { options }) },
      models,
    );
    expect({
      ...selection,
      params: selection.params?.toSorted((a, b) => a.id.localeCompare(b.id)),
    }).toEqual({
      id: "grok-4.5",
      params,
    });
  });

  it.each([
    { context: undefined, maxMode: true },
    { context: "300k", maxMode: undefined },
  ])("sets Max Mode from the catalog for context $context", ({ context, maxMode }) => {
    const sdkModels = [
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        parameters: [{ id: "context", values: [{ value: "300k" }, { value: "1m" }] }],
        variants: [
          { displayName: "300K", params: [{ id: "context", value: "300k" }] },
          {
            displayName: "1M",
            isDefault: true,
            isMaxMode: true,
            params: [{ id: "context", value: "1m" }],
          },
        ],
      },
    ];
    const selection = cursorSdkModelSelection(
      {
        instanceId,
        model: "gemini-4-neon",
        ...(context === undefined ? {} : { options: [{ id: "contextWindow", value: context }] }),
      },
      buildCursorDiscoveredModelsFromSdk(sdkModels),
      sdkModels,
    );
    expect(selection.maxMode).toBe(maxMode);
  });

  it("sends a combination the catalog offers when the selection's is missing", () => {
    // Fast runs only at 300K.
    const sdkModels = [
      {
        id: "partial-model",
        displayName: "Partial Model",
        parameters: [
          { id: "context", values: [{ value: "300k" }, { value: "1m" }] },
          { id: "fast", values: [{ value: "false" }, { value: "true" }] },
        ],
        variants: [
          ["300k", "false"],
          ["300k", "true"],
          ["1m", "false"],
        ].map(([context = "", fast = ""]) => ({
          displayName: "Partial Model",
          isDefault: context === "1m",
          params: [
            { id: "context", value: context },
            { id: "fast", value: fast },
          ],
        })),
      },
    ];
    const discovered = buildCursorDiscoveredModelsFromSdk(sdkModels);
    const select = (options: Array<{ id: string; value: string | boolean }>) => {
      const selection = { instanceId, model: "partial-model", options };
      return {
        params: cursorSdkModelSelection(selection, discovered, sdkModels).params,
        tokens: cursorContextWindowTokens(selection, discovered),
      };
    };
    const fast = { id: "fastMode", value: true };
    // The unset context gives way to the picked Fast.
    expect(select([fast])).toEqual({
      params: [
        { id: "fast", value: "true" },
        { id: "context", value: "300k" },
      ],
      tokens: 300_000,
    });
    // With both saved, the option listed first stays.
    expect(select([fast, { id: "contextWindow", value: "1m" }])).toEqual({
      params: [
        { id: "fast", value: "false" },
        { id: "context", value: "1m" },
      ],
      tokens: 1_000_000,
    });
  });

  it("sends no parameters for a model missing from the catalog", () => {
    expect(cursorSdkModelSelection({ instanceId, model: "auto" }, models)).toEqual({
      id: "default",
    });
  });

  it("resolves catalog defaults, maxMode, effort, and context window by alias", () => {
    const sdkModels = [
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        aliases: ["neon"],
        parameters: [
          { id: "effort", values: [{ value: "medium" }, { value: "high" }] },
          { id: "context", values: [{ value: "300k" }, { value: "1m" }] },
        ],
        variants: [
          {
            displayName: "1M High",
            isDefault: true,
            isMaxMode: true,
            params: [
              { id: "effort", value: "high" },
              { id: "context", value: "1m" },
            ],
          },
        ],
      },
    ];
    const discovered = buildCursorDiscoveredModelsFromSdk(sdkModels);
    const selection = cursorSdkModelSelection({ instanceId, model: "neon" }, discovered, sdkModels);
    expect(selection).toEqual({
      id: "neon",
      params: [
        { id: "effort", value: "high" },
        { id: "context", value: "1m" },
      ],
      maxMode: true,
    });
    expect(cursorSdkReasoningEffort(selection)).toBe("high");
    expect(cursorContextWindowTokens({ instanceId, model: "neon" }, discovered)).toBe(1_000_000);
  });
});

describe("cursorSdkReasoningEffort", () => {
  it("names the effort a run sends, including the catalog default", () => {
    const effort = (model: string, options?: ReadonlyArray<{ id: string; value: string }>) =>
      cursorSdkReasoningEffort(
        cursorSdkModelSelection(
          { instanceId, model, ...(options === undefined ? {} : { options }) },
          models,
        ),
      );
    expect(effort("grok-4.5")).toBe("high");
    expect(effort("grok-4.5", [{ id: "effort", value: "low" }])).toBe("low");
    expect(effort("composer-2.5")).toBeUndefined();
    expect(
      cursorSdkReasoningEffort({
        id: "grok-4.7",
        params: [{ id: "reasoning_effort", value: "xhigh" }],
      }),
    ).toBe("xhigh");
  });
});
