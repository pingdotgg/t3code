// @effect-diagnostics nodeBuiltinImport:off -- Promise-based cass CLI boundary, shared by index and query subprocesses.
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export async function cassSessionCommandOptions(
  settingsPath: string,
  dbPath = join(dirname(settingsPath), "statev2.sqlite"),
): Promise<{ env: NodeJS.ProcessEnv; model: "minilm" | "external" }> {
  let remote = false;
  try {
    const settings: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    remote =
      resolve(settingsPath) === resolve(dirname(dbPath), "settings.json") &&
      typeof settings === "object" &&
      settings !== null &&
      "cassRemoteEmbeddings" in settings &&
      settings.cassRemoteEmbeddings === true;
  } catch {
    // Missing, unreadable, or invalid settings cannot grant consent.
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CASS_EXTERNAL_EMBEDDING")) delete env[key];
  }
  const model = remote ? "external" : "minilm";
  delete env.CASS_T3_SETTINGS_PATH;
  env.CASS_T3_DATABASE = dbPath;
  env.CASS_SEMANTIC_EMBEDDER = model;
  env.CASS_EXTERNAL_EMBEDDINGS = remote ? "1" : "0";
  if (remote) {
    env.CASS_EXTERNAL_EMBEDDING_URL = "https://soclaas-api.comp.nus.edu.sg/v1/embeddings";
    env.CASS_EXTERNAL_EMBEDDING_MODEL = "qwen3-embedding";
    env.CASS_EXTERNAL_EMBEDDING_DIMENSION = "2560";
    if (process.env.SOCLAAS_API_KEY)
      env.CASS_EXTERNAL_EMBEDDING_API_KEY = process.env.SOCLAAS_API_KEY;
  }
  return { env, model };
}
