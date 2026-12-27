import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { catalog } from "./catalog.mjs";
import { digest, check } from "./study.mjs";

const root = NodePath.resolve(import.meta.dirname, "..");
const source = NodePath.join(root, "apps/server/src/bin.ts");
const packaged = !NodeFS.existsSync(source);
const binary = packaged ? NodePath.join(root, "apps/server/dist/bin.mjs") : source;
const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// The host owns authentication. No credentials, source text or questions on the command line.
export function bridge(home) {
  const profile = NodePath.join(home, "host");
  const inbox = NodePath.join(home, "packets");
  const workflow = NodePath.join(profile, "kepler-read.mjs");
  const env = {
    ...process.env,
    T3CODE_HOME: profile,
    T3CODE_WORKFLOWS: workflow,
    KEPLER_PACKETS: inbox,
    T3CODE_HOST: "127.0.0.1",
    T3CODE_LAN: "false",
    T3CODE_TAILSCALE_SERVE: "false",
  };
  const cli = async (...args) => {
    const { stdout } = await exec(process.execPath, [binary, ...args, "--base-dir", profile], {
      cwd: profile,
      env,
      timeout: 45000,
      maxBuffer: 2 ** 21,
    });
    return stdout;
  };
  async function query(...args) {
    return JSON.parse(await cli("workflow", ...args, "--json"));
  }
  return {
    pair: () => cli("pair"),
    async prepareResearch() {
      const root = NodePath.join(home, "Research");
      const marker = NodePath.join(profile, "research-initialized");
      if (NodeFS.existsSync(marker)) return;
      NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
      await cli("project", "add", root, "--title", "Research");
      NodeFS.writeFileSync(marker, "1", { flag: "wx", mode: 0o600 });
    },
    async providers() {
      return catalog(JSON.parse(await cli("usage", "providers")));
    },
    async start() {
      check(
        packaged
          ? NodeFS.existsSync(NodePath.join(root, "apps/server/dist/client/index.html"))
          : NodeFS.existsSync(NodePath.join(root, "apps/web/dist/index.html")) &&
              NodeFS.existsSync(NodePath.join(root, "apps/server/node_modules/effect")),
        "Build the host first. See README.md for agent setup.",
      );
      for (const dir of [inbox, NodePath.join(profile, "userdata")])
        NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const settings = NodePath.join(profile, "userdata/settings.json");
      if (!NodeFS.existsSync(settings))
        NodeFS.writeFileSync(
          settings,
          JSON.stringify({
            workflowsEnabled: true,
            telemetryTier: "off",
            defaultRuntimeMode: "approval-required",
            promptSuggestionsEnabled: false,
            enableAgentBrowserAccess: false,
          }),
          { mode: 0o600, flag: "wx" },
        );
      const code = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "workflows/read.mjs"));
      if (!NodeFS.existsSync(workflow))
        NodeFS.writeFileSync(workflow, code, { mode: 0o600, flag: "wx" });
      check(
        NodeFS.readFileSync(workflow).equals(code),
        "Kepler workflow differs from the installed copy. Inspect the host profile before continuing.",
      );
      const child = NodeChildProcess.spawn(
        process.execPath,
        [binary, "serve", "--base-dir", profile, "--port", "4467", "--host", "127.0.0.1"],
        { cwd: profile, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stderr.resume();
      try {
        await new Promise((ok, fail) => {
          const timeout = setTimeout(() => fail(new Error("Agent host timed out.")), 60000);
          const done = () => {
            clearTimeout(timeout);
            ok();
          };
          child.once("error", (err) => {
            clearTimeout(timeout);
            fail(err);
          });
          child.once("exit", () => {
            clearTimeout(timeout);
            fail(new Error("Agent host stopped. Check port 4467 and the Kepler host logs."));
          });
          let buffer = "";
          child.stdout.on("data", (chunk) => {
            buffer = (buffer + chunk.toString()).slice(-4000);
            if (buffer.includes("Listening on http://127.0.0.1:4467")) done();
          });
        });
        await query("list", "--limit", "1");
        return child;
      } catch (error) {
        child.kill();
        throw error;
      }
    },
    async launch(study, run) {
      const routes = [];
      for (const [index, route] of run.routes.entries()) {
        const project = NodePath.join(home, "sessions", run.id, String(index));
        NodeFS.mkdirSync(project, { recursive: true, mode: 0o700 });
        await cli(
          "project",
          "add",
          project,
          "--title",
          "Kepler " + run.id.slice(0, 8) + " " + route.role,
        );
        routes.push({ ...route, project });
      }
      const body = JSON.stringify({
        question: study.question,
        text: study.sources[run.revision - 1].text,
        routes,
      });
      const hash = digest(body);
      NodeFS.writeFileSync(NodePath.join(inbox, hash + ".json"), body, { mode: 0o600, flag: "wx" });
      const { run: remote } = await query(
        "start",
        "kepler-read",
        "--input",
        JSON.stringify({ digest: hash }),
        "--key",
        run.id,
      );
      return { remote: remote.runId, status: "running" };
    },
    async inspect(run, stop) {
      const { run: remote, steps } = await query(stop ? "cancel" : "show", run.remote);
      check(
        remote.runId === run.remote && remote.workflow === "kepler-read",
        "Unexpected host response.",
      );
      const result = {
        status: remote.status,
        tasks: steps
          .filter((s) => s.kind === "agent")
          .map(({ name, status, threadId, attempts }) => ({ name, status, threadId, attempts })),
      };
      if (remote.status === "completed") {
        check(
          Array.isArray(remote.result) && remote.result.length === run.routes.length,
          "Invalid agent result.",
        );
        result.results = remote.result;
        const errors = result.results.filter((x) => x.error).length;
        if (errors) result.status = errors === result.results.length ? "failed" : "partial";
      }
      return result;
    },
  };
}
