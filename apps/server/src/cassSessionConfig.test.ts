// @effect-diagnostics nodeBuiltinImport:off -- Exercise the CLI preference file boundary in a temporary environment.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { cassSessionCommandOptions } from "./cassSessionConfig.ts";

describe("cass session embedding consent", () => {
  let dir: string;
  let settingsPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cass-consent-"));
    settingsPath = join(dir, "settings.json");
    vi.stubEnv("CASS_SEMANTIC_EMBEDDER", "external");
    vi.stubEnv("CASS_EXTERNAL_EMBEDDINGS", "1");
    vi.stubEnv("CASS_EXTERNAL_EMBEDDING_URL", "https://other.invalid/v1/embeddings");
    vi.stubEnv("CASS_EXTERNAL_EMBEDDING_API_KEY", "stale");
    vi.stubEnv("CASS_T3_SETTINGS_PATH", "/other/settings.json");
    vi.stubEnv("CASS_T3_DATABASE", "/other/statev2.sqlite");
    vi.stubEnv("SOCLAAS_API_KEY", "fixture");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    undefined,
    "{",
    "{}",
    '{"cassRemoteEmbeddings":"true"}',
    '{"cassRemoteEmbeddings":false}',
  ])("ignores ambient remote consent when stored settings are %s", async (contents) => {
    if (contents !== undefined) await writeFile(settingsPath, contents);
    const { env, model } = await cassSessionCommandOptions(settingsPath);
    expect(model).toBe("minilm");
    expect(env.CASS_EXTERNAL_EMBEDDINGS).toBe("0");
    expect(env.CASS_SEMANTIC_EMBEDDER).toBe("minilm");
    expect(env.CASS_EXTERNAL_EMBEDDING_URL).toBeUndefined();
    expect(env.CASS_EXTERNAL_EMBEDDING_API_KEY).toBeUndefined();
    expect(env.CASS_T3_DATABASE).toBe(join(dir, "statev2.sqlite"));
  });

  it("does not apply another database environment's consent", async () => {
    await writeFile(settingsPath, '{"cassRemoteEmbeddings":true}');
    const { env, model } = await cassSessionCommandOptions(
      settingsPath,
      join(dir, "other", "statev2.sqlite"),
    );
    expect(model).toBe("minilm");
    expect(env.CASS_EXTERNAL_EMBEDDINGS).toBe("0");
    expect(env.CASS_T3_SETTINGS_PATH).toBeUndefined();
  });

  it("uses only the SoCLaaS model and endpoint and honors subsequent revocation", async () => {
    await writeFile(settingsPath, '{"cassRemoteEmbeddings":true}');
    const { env, model } = await cassSessionCommandOptions(settingsPath);
    expect(model).toBe("external");
    expect(env).toMatchObject({
      CASS_SEMANTIC_EMBEDDER: "external",
      CASS_EXTERNAL_EMBEDDINGS: "1",
      CASS_EXTERNAL_EMBEDDING_MODEL: "qwen3-embedding",
      CASS_EXTERNAL_EMBEDDING_DIMENSION: "2560",
      CASS_EXTERNAL_EMBEDDING_URL: "https://soclaas-api.comp.nus.edu.sg/v1/embeddings",
      CASS_EXTERNAL_EMBEDDING_API_KEY: "fixture",
      CASS_T3_DATABASE: join(dir, "statev2.sqlite"),
    });
    await writeFile(settingsPath, "{}");
    expect((await cassSessionCommandOptions(settingsPath)).model).toBe("minilm");
  });
});
