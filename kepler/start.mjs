import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { checkRoutes, checkLimit, setLimit } from "./catalog.mjs";
import { bridge } from "./agents.mjs";
import { Invalid, check, create, edit, plan, report } from "./study.mjs";

process.umask(0o077);
const home = NodePath.resolve(
  process.env.KEPLER_HOME || NodePath.join(NodeOS.homedir(), ".kepler"),
);
const host = bridge(home);
if (process.argv.includes("--pair")) {
  console.log(await host.pair());
  process.exit(0);
}
const agents = process.argv.includes("--agents");
const port = Number(process.env.KEPLER_PORT || 4466);
const token = NodeCrypto.randomBytes(32).toString("hex");
NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "studies.sqlite"));
db.exec(
  "CREATE TABLE IF NOT EXISTS studies(id TEXT PRIMARY KEY, title TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL)",
);
const insert = db.prepare("INSERT INTO studies VALUES(?,?,?,?)");
const list = db.prepare("SELECT id,title FROM studies ORDER BY rowid DESC");
const read = db.prepare("SELECT body FROM studies WHERE id=?");
const update = db.prepare("UPDATE studies SET version=?,body=? WHERE id=? AND version=?");
const remove = db.prepare("DELETE FROM studies WHERE id=? AND version=?");
const sample = () =>
  create(
    {
      title: "Second review",
      question: "Did the second review reduce total errors by 75%?",
      text: NodeFS.readFileSync(NodePath.join(import.meta.dirname, "paired-24.csv"), "utf8"),
      kind: "paired",
    },
    true,
  );
function add(s) {
  insert.run(s.id, s.title, s.version, JSON.stringify(s));
  return s;
}
function load(id) {
  const row = read.get(id);
  check(row, "Study missing. Reload the workspace.");
  return JSON.parse(row.body);
}
function save(s) {
  const prev = s.version++;
  check(
    update.run(s.version, JSON.stringify(s), s.id, prev).changes === 1,
    "Another tab changed the study. Reload it first.",
  );
  return s;
}
function recover() {
  if (!list.get()) add(sample());
  // Do not replay a possibly billable dispatch after a crash.
  for (const { id } of list.all()) {
    const study = load(id);
    const pending = study.runs.find((r) => r.status === "starting" && !r.remote);
    if (pending) {
      pending.status = "unknown";
      pending.message = "Interrupted during dispatch. Inspect host workflows before retrying.";
      save(study);
    }
  }
}
const busy = new Set();
const open = (r) => ["starting", "running", "waiting", "paused", "queued"].includes(r.status);
async function handle(input) {
  check(input && typeof input === "object", "Missing request.");
  const { action, id, version } = input;
  if (action === "list") return { studies: list.all(), agents };
  if (action === "providers" || action === "pair") {
    check(agents, "Start Kepler with --agents to connect.");
    if (action === "providers") return host.providers();
    // Never return the more privileged host link to a research workspace client.
    console.log(await host.pair());
    return { printed: true };
  }
  if (action === "create") return add(create(input));
  if (action === "sample") return add(sample());
  check(typeof id === "string", "Select a study.");
  const study = load(id);
  if (action === "get") return study;
  check(study.version === version, "This study changed. Reopen it before making another edit.");
  if (action === "export") return { study, markdown: report(study) };
  check(!busy.has(id), "A request for this study is in progress.");
  if (action === "limit") {
    setLimit(study, input.limit);
    return save(study);
  }
  if (action === "remove") {
    check(!study.runs.some((r) => r.remote && open(r)), "Stop the active run first.");
    remove.run(id, version);
    return {};
  }
  if (["draft", "hold", "revise"].includes(action)) {
    edit(study, input);
    return save(study);
  }
  check(agents, "Agent access is off. Start Kepler with --agents to connect.");
  busy.add(id);
  try {
    if (action === "run") {
      check(input.confirm === true, "Confirm the agent destinations first.");
      check(!study.runs.some((r) => open(r)), "This study has an unfinished run.");
      const run = plan(study, input);
      checkLimit(study, run);
      checkRoutes(run, input.routes, await host.providers());
      study.runs.push(run);
      save(study);
      try {
        Object.assign(run, await host.launch(study, run));
      } catch {
        run.status = "unknown";
        run.message = "Launch was not confirmed. Inspect host workflows before retrying.";
      }
    } else {
      check(action === "sync" || action === "stop", "Unknown action.");
      const run = study.runs.find((r) => r.id === input.runId);
      check(run?.remote && open(run), "Select an active run.");
      Object.assign(run, await host.inspect(run, action === "stop"));
    }
    return save(study);
  } finally {
    busy.delete(id);
  }
}
const files = new Map([
  ["/", "index.html"],
  ["/app.mjs", "app.mjs"],
  ["/theme.css", "theme.css"],
  ["/kepler.svg", "kepler.svg"],
]);
const types = { html: "text/html", mjs: "text/javascript", css: "text/css", svg: "image/svg+xml" };
let origin;
const server = NodeHttp.createServer(async (req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const reply = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (!origin || req.headers.host !== origin.slice(7))
    return reply(403, { error: "Invalid host." });
  if (req.method === "GET" && files.has(req.url)) {
    const name = files.get(req.url);
    res.writeHead(200, { "Content-Type": types[name.split(".").pop()] + "; charset=utf-8" });
    return res.end(NodeFS.readFileSync(NodePath.join(import.meta.dirname, "ui", name)));
  }
  if (req.url !== "/api" || req.method !== "POST") return reply(404, { error: "Unknown route." });
  if (
    req.headers.authorization !== "Bearer " + token ||
    req.headers.origin !== origin ||
    req.headers["content-type"] !== "application/json"
  )
    return reply(403, { error: "Reopen the private link from the Kepler terminal." });
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      check(size <= 240000, "Request too large.");
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    reply(200, await handle(input));
  } catch (e) {
    reply(e instanceof Invalid ? 400 : 500, {
      error:
        e instanceof Invalid
          ? e.message
          : "Request failed. Check the local host and reopen the study.",
    });
  }
});

let child;
function shutdown() {
  server.close();
  if (child) child.kill();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.on("error", (err) => {
  console.error(err.message);
  shutdown();
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", async () => {
  try {
    if (agents) {
      console.log("Starting the Kepler agent host…");
      child = await host.start();
      child.once("exit", () => server.close());
      console.log(
        "For sign-in and approvals run node kepler/start.mjs --pair in another terminal.",
      );
    }
    recover();
    origin = "http://127.0.0.1:" + server.address().port;
    console.log("Kepler · Private local link (do not share)\n" + origin + "/#" + token);
  } catch (e) {
    console.error(
      e instanceof Invalid
        ? e.message
        : "Could not start the agent host. Check the build, port 4467 and host logs.",
    );
    shutdown();
    process.exitCode = 1;
  }
});
