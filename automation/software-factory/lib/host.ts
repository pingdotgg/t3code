// The factory's reach into the hosting server: secrets, TruSphere MCP and `gh`.
// Every call here is made from inside a workflow step; nothing it reads is returned to the journal
// unless the caller returns it, and callers never return a secret or a token.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, t3code/no-global-process-runtime -- plain Node helpers that workflow steps wrap in Effect.tryPromise.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { appSettings, installationToken } from "./github-app.ts";
import { callTool } from "./mcp.ts";
import { readSecret, type SecretSources } from "./secrets.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const T3CODE_REPO = "Truly-Free-Inc/t3code";
export const TRUSPHERE_REPO = "Truly-Free-Inc/trusphere";

const nodeSecretSources = (): SecretSources => ({
  env: process.env,
  platform: process.platform,
  readFile: (path) => NodeFSP.readFile(path, "utf8"),
  stat: async (path) => {
    const stats = await NodeFSP.stat(path);
    return { mode: stats.mode, uid: stats.uid };
  },
  uid: typeof process.getuid === "function" ? process.getuid() : null,
  keychain: async (service, account) => {
    try {
      const { stdout } = await execFile("security", [
        "find-generic-password",
        "-s",
        service,
        ...(account === null ? [] : ["-a", account]),
        "-w",
      ]);
      return stdout.trim();
    } catch {
      return null;
    }
  },
});

export const webhookSecret = () => readSecret({ kind: "webhook" }, nodeSecretSources());

/** Calls a TruSphere Work MCP tool at `base` as the factory's own service account. */
export const work = async (base: string, name: string, args: Record<string, unknown>) =>
  callTool(
    {
      base,
      apiKey: await readSecret(
        { kind: "trusphere", host: new URL(base).host },
        nodeSecretSources(),
      ),
      fetch,
    },
    name,
    args,
  );

/** A plain GET on the TruSphere API with the factory key: `null` on 404, the JSON otherwise. */
export const trusphereGet = async (base: string, path: string): Promise<unknown> => {
  const apiKey = await readSecret(
    { kind: "trusphere", host: new URL(base).host },
    nodeSecretSources(),
  );
  const response = await fetch(`${base.replace(/\/+$/, "")}${path}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`TruSphere answered HTTP ${response.status} to GET ${path}.`);
  return response.json();
};

/** Whether `gh` runs as the GitHub App (true) or as whatever it is already signed in as. */
export const usesGithubApp = () => appSettings(process.env) !== null;

const githubEnv = async (repository: string): Promise<NodeJS.ProcessEnv> => {
  const settings = appSettings(process.env);
  if (settings === null) return process.env;
  const token = await installationToken({
    settings,
    privateKeyPem: await NodeFSP.readFile(settings.keyFile, "utf8"),
    repository,
    nowSeconds: Math.floor(Date.now() / 1000),
    fetch,
  });
  return { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token };
};

/** Runs `gh` with a fresh app token for `repository`'s installation (or the ambient login). */
export const gh = async (args: ReadonlyArray<string>, repository = T3CODE_REPO) => {
  const { stdout } = await execFile("gh", [...args], {
    env: await githubEnv(repository),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
};

export const ghJson = async <A>(args: ReadonlyArray<string>, repository = T3CODE_REPO) =>
  JSON.parse(await gh(args, repository)) as A;

/** Where a run keeps the report files its agents read: SOFTWARE_FACTORY_DATA_DIR, else under T3 home. */
export const dataDir = (itemKey: string) =>
  NodePath.join(
    process.env["SOFTWARE_FACTORY_DATA_DIR"] ||
      NodePath.join(process.env["T3CODE_HOME"] || NodeOS.homedir(), "software-factory"),
    itemKey.replace(/[^\w.-]/g, "_"),
  );

export const writeDataFile = async (itemKey: string, name: string, contents: Buffer | string) => {
  const directory = dataDir(itemKey);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = NodePath.join(directory, name.replace(/[^\w.-]/g, "_"));
  await NodeFSP.writeFile(file, contents, { mode: 0o600 });
  return file;
};

/** `git fetch` of one tag into a project folder, so a worktree can start from it. */
export const fetchTag = async (folder: string, tag: string) => {
  await execFile(
    "git",
    ["-C", folder, "fetch", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`],
    {
      env: await githubEnv(T3CODE_REPO).then((env) => ({
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        ...(env["GH_TOKEN"]
          ? {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
              GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${env["GH_TOKEN"]}`).toString("base64")}`,
            }
          : {}),
      })),
    },
  );
};
