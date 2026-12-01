import { expect, it } from "vite-plus/test";
import {
  getJcodeModelRoute,
  groupJcodeModelRoutes,
  jcodeModelFamily,
  jcodeRouteDetail,
  jcodeRouteGroup,
} from "./providerSubProviders.js";

it("groups JCode routes by model within each instance while retaining exact route IDs", () => {
  const models = [
    { instanceId: "jcode", slug: "jcode-route:a", name: "gpt-5 (OpenAI, responses)" },
    { instanceId: "jcode", slug: "jcode-route:b", name: "gpt-5 (Gateway (EU), chat_completions)" },
    { instanceId: "jcode", slug: "jcode-route:c", name: "gpt-5-mini (OpenAI, responses)" },
    { instanceId: "other-jcode", slug: "jcode-route:a", name: "gpt-5 (OpenAI, responses)" },
    { instanceId: "codex", slug: "gpt-5", name: "gpt-5 (OpenAI, responses)" },
    { instanceId: "jcode", slug: "jcode-route:unknown", name: "Unrecognized route" },
  ];
  expect(groupJcodeModelRoutes(models, (model) => model)).toEqual([
    [models[0], models[1]],
    [models[2]],
    [models[3]],
    [models[4]],
    [models[5]],
  ]);
  expect(getJcodeModelRoute(models[1]!)).toEqual({
    name: "gpt-5",
    provider: "Gateway (EU)",
    apiMethod: "chat_completions",
    family: "gpt5",
  });
  expect(getJcodeModelRoute(models[4]!)).toBeNull();
  expect(getJcodeModelRoute(models[5]!)).toBeNull();
});

it("groups one model's spellings and serving variants under its plainest name", () => {
  const route = (slug: string, name: string) => ({ instanceId: "jcode", slug, name });
  const models = [
    route("jcode-route:tee", "zai-org/GLM-5.2-TEE (chutes, openai-compatible:chutes)"),
    route("jcode-route:fast", "glm-5.2-fast (zai, openai-compatible:zai)"),
    route("jcode-route:glm", "glm-5.2 (zai, openai-compatible:zai)"),
    route("jcode-route:glm-or", "glm-5.2 (OpenRouter, openrouter)"),
    route("jcode-route:bare", "glm5.2 (antseed, openai-compatible:antseed)"),
    route("jcode-route:flash", "glm-5.2-flash (zai, openai-compatible:zai)"),
    route("jcode-route:uncensored", "glm-5.2-uncensored (venice, openai-compatible:venice)"),
  ];
  expect(groupJcodeModelRoutes(models, (model) => model)).toEqual([
    [models[2], models[3], models[4], models[1], models[6], models[0]],
    [models[5]],
  ]);
  expect(jcodeModelFamily("deepseek-v4-1-flash-1017-ultrafast")).toBe(
    jcodeModelFamily("deepseek-ai/DeepSeek-V4.1-Flash-1017-TEE"),
  );
  expect(jcodeModelFamily("qwen3-235b")).not.toBe(jcodeModelFamily("qwen3.235b-slow"));
  const tee = getJcodeModelRoute(models[0]!)!;
  expect(jcodeRouteDetail(tee, "glm-5.2")).toBe("zai-org/GLM-5.2-TEE · openai-compatible:chutes");
  expect(jcodeRouteDetail(tee, tee.name)).toBe("openai-compatible:chutes");
});

it("groups dated, prefixed, tagged and fine-tuned spellings of a model", () => {
  const same = [
    ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "sana/claude-haiku-4-5-20251001"],
    ["claude-opus-4-6", "opus-4.6", "anthropic/claude-opus-4.6"],
    ["gpt-5-mini", "sana/gpt-5-mini-2025-08-07"],
    ["gpt-5.6-sol", "gpt-5.6-sol[web]"],
    ["gpt-oss-120b", "gpt-oss:120b"],
    ["gemma-4-31b", "gemma4:31b", "google-gemma-4-31b-instruct", "google/gemma-4-31B-it"],
    ["nemotron-3-nano:30b", "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B"],
    ["minimax-m2.5", "MiniMax-M2.5-highspeed", "minimax-m2.5-free"],
    ["qwen3.5-397b", "Qwen/Qwen3.5-397B-A17B-TEE", "qwen3.5:397b"],
    ["deepseek-v4-pro", "deepseek-ai/DeepSeek-V4-Pro-0813", "deepseek-v4-pro-0813"],
    ["qwen3.8-max", "Qwen/Qwen3.8-Max-0902"],
    ["deepseek-v4.1-flash-uncensored", "dealignai/DeepSeek-V4.1-Flash-1017-UNCENSORED-TEE"],
    ["gemma-4-31b", "google/gemma-4-31B-turbo-TEE"],
    ["gemma-4-31b-it", "coder3101/gemma-4-31B-it-heretic-TEE"],
    ["qwen3-235b-a22b-instruct-2507", "qwen3-235b-a22b-thinking-2507"],
    [
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-uncensored",
      "deepseek-v4.1-flash-expires-on-0910",
    ],
    ["gpt-6-mini[web]", "gpt-6-thinking-mini[web]"],
    ["qwen3.8-max", "qwen3.8-max-preview"],
    ["abliterated-model-large-v2", "abliteration-abliterated-model-large-v2"],
    ["grok-4.6", "grok-4.6-high", "grok-4.6-low", "grok-4.6-fast-xhigh", "grok-4.6-medium"],
    ["gemini-3.5-flash", "gemini-3.5-flash-high", "gemini-3.5-flash-extra-low"],
    ["grok-4.5", "grok-4.5-fast-high"],
    ["gemini-3.1-pro", "gemini-3.1-pro-preview-low"],
    ["grok-4.20", "grok-4.20-0309-reasoning", "grok-4.20-0309-non-reasoning"],
    ["gpt-5.2", "gpt-5.2-chat-latest"],
    ["claude-haiku-5-5", "claude-haiku-5.5-1m"],
    ["abliterated-model-large-v2", "abliterated-large-v2"],
    ["openai-gpt-62-sol", "gpt-6.2-sol"],
    ["gpt-35-turbo", "gpt-3.5"],
  ];
  for (const names of same) {
    expect(new Set(names.map(jcodeModelFamily))).toHaveLength(1);
  }
  const apart = [
    ["claude-opus-4-5-20251101", "claude-opus-4-6"],
    ["glm-5", "glm-5v-turbo"],
    ["glm-5.3", "glm-5.3-flash"],
    ["gpt-6", "gpt-6-mini"],
    ["gemini-3.1-pro", "gemini-3.1-flash-lite"],
    ["grok-4.6", "grok-4.7"],
    ["gemma-3-270m", "gemma-3"],
    ["gemini-3.5-flash", "gemini-3.5-flash-lite"],
    ["mistral-medium-3", "mistral-small-3"],
    ["gpt-6.2-sol", "gpt-6.2-sol-pro"],
    ["abliterated-model-large-v2", "abliterated-model-flash-v2"],
  ];
  for (const [a, b] of apart) {
    expect(jcodeModelFamily(a!)).not.toBe(jcodeModelFamily(b!));
  }
  const route = (slug: string, name: string) => ({ instanceId: "jcode", slug, name });
  const dated = route("jcode-route:dated", "claude-haiku-4-5-20251001 (Claude Code, claude-code)");
  const alias = route("jcode-route:alias", "claude-haiku-4-5 (antseed, openai-compatible:antseed)");
  const tagged = route(
    "jcode-route:tagged",
    "deepseek-v4-flash-0731 (antseed, openai-compatible:antseed)",
  );
  const plain = route("jcode-route:plain", "deepseek-v4-flash (a6api, openai-compatible:a6api)");
  expect(groupJcodeModelRoutes([dated, alias, tagged, plain], (model) => model)).toEqual([
    [alias, dated],
    [plain, tagged],
  ]);
});

it("groups a size only some providers spell with the unsized model when the list has no other size", () => {
  const route = (slug: string, name: string) => ({ instanceId: "jcode", slug, name });
  const ultra = route("jcode-route:ultra", "nemotron-3-ultra (a6api, openai-compatible:a6api)");
  const ultraSized = route("jcode-route:ultra-a", "nemotron-3-ultra-550b (antseed, responses)");
  const ultraSizedB = route("jcode-route:ultra-b", "nemotron-3-ultra-550b (Gateway, responses)");
  const next = route("jcode-route:next", "qwen3-coder-next (a6api, openai-compatible:a6api)");
  const nextSized = route("jcode-route:next-80b", "qwen3-coder-next-80b (antseed, responses)");
  const qwen = route("jcode-route:qwen", "qwen3.5 (a6api, openai-compatible:a6api)");
  const qwenSmall = route("jcode-route:qwen-27b", "qwen3.5-27b (antseed, responses)");
  const qwenLarge = route("jcode-route:qwen-397b", "qwen3.5-397b (antseed, responses)");
  const otherInstance = {
    ...route("jcode-route:other", "nemotron-3-ultra-550b (OpenAI, responses)"),
    instanceId: "other-jcode",
  };
  const models = [
    ultraSized,
    ultra,
    next,
    qwen,
    qwenSmall,
    ultraSizedB,
    nextSized,
    qwenLarge,
    otherInstance,
  ];
  expect(groupJcodeModelRoutes(models, (model) => model)).toEqual([
    [ultra, ultraSized, ultraSizedB],
    [next, nextSized],
    [qwen],
    [qwenSmall],
    [qwenLarge],
    [otherInstance],
  ]);
  for (const name of ["nemotron-3-ultra", "nemotron-3-ultra-550b"]) {
    expect(jcodeRouteGroup(models, (model) => model, name)).toEqual([
      ultra,
      ultraSized,
      ultraSizedB,
    ]);
  }
  expect(jcodeRouteGroup(models, (model) => model, "qwen3.5-27b")).toEqual([qwenSmall]);
  expect(jcodeRouteGroup(models, (model) => model, "missing")).toEqual([]);
});
