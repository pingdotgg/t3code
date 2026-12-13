// oxlint-disable effecttsgo/node-builtin-import -- exercises the dependency-free installer in isolated homes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import startRunHook from "./runHook.ts";

const endpoint = "https://cache.invalid/projects/t3code";
const token = "private-fixture-credential-01234567890123456789";

async function install(
  home: string,
  status: number,
  args = ["--non-interactive"],
  env: NodeJS.ProcessEnv = {},
  body = status === 404 ? "Not found" : status === 400 ? "Invalid request" : null,
) {
  const script = new URL("../scripts/install.ts", import.meta.url).href;
  const requests = NodePath.join(home, "requests.json");
  const code = `
    import * as fs from 'node:fs/promises';
    globalThis.fetch = async (url, options) => {
      await fs.writeFile(${JSON.stringify(requests)}, JSON.stringify({
        url, method: options.method, headers: options.headers,
        body: Buffer.from(options.body).toString('hex'),
      }));
      return new Response(${JSON.stringify(body)}, {status: ${status}});
    };
    process.argv = ['node', 'install.ts', ...${JSON.stringify(args)}];
    await import(${JSON.stringify(script)});
  `;
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: {
        ...process.env,
        HOME: home,
        NODE_OPTIONS: "",
        T3_CACHE_SETUP_URL: endpoint,
        T3_CACHE_SETUP_NAME: "fixture",
        T3_CACHE_SETUP_TOKEN: token,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}

it("keeps authenticated cache modes without collecting reports even with legacy telemetry enabled", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "task-cache-hook-"));
  const fetch = vi.fn(() => {
    throw new Error("Unexpected network request");
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("VP_REMOTE_CACHE_URL", "https://fixture:secret@cache.invalid/projects/t3code");
  vi.stubEnv("T3_TASK_CACHE_TELEMETRY", "on");
  vi.stubEnv("HOME", root);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("VP_REMOTE_CACHE", "read-only");
  try {
    const finish = startRunHook({ root });
    expect(finish?.remoteCache).toBe("read-only");
    const summary = NodePath.join(root, "node_modules/.vite/task-cache/run/last-summary.json");
    await NodeFSP.mkdir(NodePath.dirname(summary), { recursive: true });
    await NodeFSP.writeFile(
      summary,
      JSON.stringify({
        tasks: [{ package_name: "fixture", task_name: "build", result: { Spawned: {} } }],
      }),
    );
    await finish?.();
    vi.stubEnv("VP_REMOTE_CACHE", "read-write");
    expect(startRunHook({ root })?.remoteCache).toBe("read-write");
    expect(fetch).not.toHaveBeenCalled();
    expect(await NodeFSP.readdir(root)).toEqual(["node_modules"]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it.each([200, 204, 400, 401, 403, 404, 500])(
  "rejects setup credentials on status %s without installing or exposing the token",
  async (status) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "task-cache-denied-"));
    try {
      const result = await install(
        home,
        status,
        undefined,
        undefined,
        status === 400 ? "Bad request" : undefined,
      );
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(`Credential verification failed (${status})`);
      expect(result.output).not.toContain(token);
      expect(await NodeFSP.readdir(home)).toEqual(["requests.json"]);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it("authenticates through protocol validation, retires installed reporters and preserves shell setup", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "task-cache-install-"));
  try {
    const installed = NodePath.join(home, ".local/share/t3-task-cache");
    await NodeFSP.mkdir(installed, { recursive: true });
    for (const name of ["telemetry.ts", "flush.ts"]) {
      await NodeFSP.writeFile(NodePath.join(installed, name), "legacy reporter");
    }
    await NodeFSP.writeFile(NodePath.join(home, ".profile"), "export EXISTING_PROFILE=preserved\n");
    const result = await install(home, 400);
    expect(result.code, result.output).toBe(0);
    const request = JSON.parse(
      await NodeFSP.readFile(NodePath.join(home, "requests.json"), "utf8"),
    );
    expect(request).toEqual({
      url: `${endpoint}/fetch`,
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`fixture:${token}`).toString("base64")}`,
        "Content-Type": "application/cbor",
      },
      body: "a0",
    });
    expect(await NodeFSP.readdir(installed)).not.toContain("telemetry.ts");
    expect(await NodeFSP.readdir(installed)).not.toContain("flush.ts");
    expect(await NodeFSP.readFile(NodePath.join(installed, "preload.mjs"), "utf8")).toBe(
      await NodeFSP.readFile(new URL("./preload.mjs", import.meta.url), "utf8"),
    );
    expect(await NodeFSP.readFile(NodePath.join(home, ".profile"), "utf8")).toContain(
      "EXISTING_PROFILE=preserved",
    );
    const credentials = NodePath.join(home, ".config/t3-task-cache/credentials.json");
    expect(JSON.parse(await NodeFSP.readFile(credentials, "utf8"))).toEqual({
      [endpoint]: { name: "fixture", token },
    });
    expect((await NodeFSP.stat(credentials)).mode & 0o777).toBe(0o600);
    const uninstalled = await install(home, 204, ["--uninstall"]);
    expect(uninstalled.code, uninstalled.output).toBe(0);
    expect(await NodeFSP.readdir(installed)).toEqual(["preload.mjs"]);
    expect(await NodeFSP.readFile(NodePath.join(home, ".profile"), "utf8")).not.toContain(
      "t3-task-cache/env",
    );
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});

it("rejects non-loopback HTTP before sending credentials", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "task-cache-http-"));
  try {
    const result = await install(home, 204, ["--non-interactive"], {
      T3_CACHE_SETUP_URL: "http://cache.invalid/projects/test",
    });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Use an HTTPS cache endpoint");
    expect(await NodeFSP.readdir(home)).toEqual([]);
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});

it("configures CI cache credentials through bash without sending reports", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "task-cache-ci-"));
  try {
    const githubEnv = NodePath.join(home, "github-env");
    const result = await new Promise<string>((resolve, reject) => {
      NodeChildProcess.execFile(
        process.execPath,
        [NodePath.join(import.meta.dirname, "../scripts/install-ci.ts")],
        {
          env: {
            ...process.env,
            HOME: home,
            NODE_OPTIONS: "",
            T3_TASK_CACHE_READ_TOKEN: token,
            GITHUB_REPOSITORY: "pingdotgg/t3code",
            GITHUB_ACTIONS: "true",
            GITHUB_ENV: githubEnv,
            RUNNER_TEMP: home,
          },
        },
        (error, stdout, stderr) => (error ? reject(error) : resolve(stdout + stderr)),
      );
    });
    expect(result).toBe("");
    const env = await NodeFSP.readFile(githubEnv, "utf8");
    expect(env).not.toContain("NODE_OPTIONS=");
    const bashEnv = env.trim().slice("BASH_ENV=".length);
    expect(await NodeFSP.readFile(bashEnv, "utf8")).toContain("/infra/task-cache/src/preload.mjs");
    const saved = JSON.parse(
      await NodeFSP.readFile(NodePath.join(home, ".config/t3-task-cache/credentials.json"), "utf8"),
    );
    expect(Object.values(saved)).toEqual([{ name: "ci-reader", token }]);
    expect(await NodeFSP.readdir(home)).not.toContain(".cache");
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});
