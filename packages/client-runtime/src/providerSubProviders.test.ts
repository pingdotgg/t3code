import { expect, it } from "vite-plus/test";
import {
  getJcodeModelRoute,
  groupJcodeModelRoutes,
  jcodeModelFamily,
  jcodeRouteDetail,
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
    [models[2], models[3], models[4], models[0], models[1]],
    [models[5]],
    [models[6]],
  ]);
  expect(jcodeModelFamily("deepseek-v4-1-flash-1017-ultrafast")).toBe(
    jcodeModelFamily("deepseek-ai/DeepSeek-V4.1-Flash-1017-TEE"),
  );
  expect(jcodeModelFamily("qwen3-235b")).not.toBe(jcodeModelFamily("qwen3.235b-slow"));
  const tee = getJcodeModelRoute(models[0]!)!;
  expect(jcodeRouteDetail(tee, "glm-5.2")).toBe("zai-org/GLM-5.2-TEE · openai-compatible:chutes");
  expect(jcodeRouteDetail(tee, tee.name)).toBe("openai-compatible:chutes");
});
