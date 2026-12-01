import { boundedJson, localBaseUrl } from "./registry.mjs";

export default async function registerLocalInference(pi) {
  const {
    T3_LOCAL_INFERENCE_URL: url,
    T3_LOCAL_INFERENCE_TOKEN: token,
    T3_LOCAL_INFERENCE_PROVIDER: provider,
  } = process.env;
  if (!url || !token || !provider)
    throw new Error("Configure the local inference gateway before loading this extension.");
  const baseUrl = localBaseUrl(url);
  const response = await fetch(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Local inference catalog returned HTTP ${response.status}.`);
  }
  const { data } = await boundedJson(response.body, 1024 * 1024);
  if (!Array.isArray(data) || data.length === 0)
    throw new Error("The local gateway returned no models.");
  pi.registerProvider(provider, {
    baseUrl,
    apiKey: "$T3_LOCAL_INFERENCE_TOKEN",
    api: "openai-completions",
    models: data.map(({ id }) => ({ id })),
  });
}
