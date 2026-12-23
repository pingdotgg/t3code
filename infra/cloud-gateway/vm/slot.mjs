// One thread's private T3 Code, agent and folder. Ordinary T3 runs inside; this only dials the gateway, copies out what apps read,
// passes work in, records every step before it runs, and keeps a small safety copy in the gateway.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { DatabaseSync, backup } from "node:sqlite";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { dial } from "./dial.mjs";
import { git, restore, save } from "./work.mjs";
import { kindOf } from "./rules.mjs";
import { brief } from "./brief.mjs";
const me = JSON.parse(fs.readFileSync(process.argv[2], "utf8")),
  CLOUD = import.meta.dirname,
  HOME = `/srv/t3cloud/s/${me.name}`,
  BASE = `${HOME}/t3home`,
  WORK = `${HOME}/work`,
  TMP = `/tmp/t3cloud/${me.name}`,
  SESSION = `${BASE}/cloud-session`,
  DB = `${BASE}/userdata/statev2.sqlite`;
const run = promisify(execFile),
  zip = promisify(zlib.zstdCompress),
  t0 = performance.now(),
  t = {},
  mark = (k) => (t[k] ??= Math.round(performance.now() - t0)),
  log = (...a) => console.error(me.name, ...a);
Object.assign(process.env, {
  HOME,
  T3_CLOUD_GIT: `${me.hub}/api/git`,
  GIT_EXEC_PATH: `${CLOUD}/git-core`,
}); // git talks to GitHub through the gateway; see git-remote-https
process.chdir("/"); // never stand in a folder that can be moved away
for (const d of [WORK, `${HOME}/.codex`, `${HOME}/.claude`, TMP])
  fs.mkdirSync(d, { recursive: true });
const T3 = (() => {
  const d = "/opt/t3cloud/runtime";
  return `${d}/${fs.readdirSync(d).sort().at(-1)}/t3`;
})();
const readOr = (f, or) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return or;
  }
};
// This machine holds no GitHub login. Git's requests carry this run's own short-lived lease, and gh reaches GitHub through a socket that adds it.
fs.writeFileSync(
  `${HOME}/.gitconfig-cloud`,
  `[user]\n\tname = ${me.git?.name ?? "T3 Cloud"}\n\temail = ${me.git?.email ?? "cloud@t3.local"}\n[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n[http "${me.hub}/"]\n\textraHeader = Authorization: Bearer ${me.token}\n[init]\n\tdefaultBranch = main\n`,
  { mode: 0o600 },
);
if (!fs.existsSync(`${HOME}/.gitconfig`))
  fs.writeFileSync(`${HOME}/.gitconfig`, `[include]\n\tpath = ${HOME}/.gitconfig-cloud\n`);
const GH = `/run/t3cloud/${me.name}.gh`;
fs.rmSync(GH, { force: true });
fs.mkdirSync(`${HOME}/.config/gh`, { recursive: true });
fs.writeFileSync(
  `${HOME}/.config/gh/config.yml`,
  `version: "1"\ngit_protocol: https\nprompt: disabled\nhttp_unix_socket: ${GH}\n`,
);
http
  .createServer((q, r) => {
    const b = [];
    q.on("data", (d) => b.push(d)).on("end", async () => {
      try {
        if (q.headers.host !== "api.github.com") {
          r.statusCode = 502;
          return r.end();
        }
        const h = Object.fromEntries(
          ["accept", "content-type", "if-none-match", "graphql-features"]
            .filter((k) => q.headers[k])
            .map((k) => [k, q.headers[k]]),
        );
        const x = await fetch(`${me.hub}/api/github${q.url}`, {
          method: q.method,
          headers: { ...h, authorization: `Bearer ${me.token}` },
          body: b.length ? Buffer.concat(b) : undefined,
        });
        r.writeHead(
          x.status,
          Object.fromEntries(
            [...x.headers].filter(([k]) =>
              ["content-type", "link", "etag", "location", "x-oauth-scopes"].includes(k),
            ),
          ),
        );
        r.end(Buffer.from(await x.arrayBuffer()));
      } catch {
        r.statusCode = 502;
        r.end();
      }
    });
  })
  .listen(GH);
const defer = () => {
  let ok;
  const p = new Promise((r) => (ok = r));
  return Object.assign(p, { ok });
};

// ---------- the gateway ----------
let farewell = null,
  parted = false;
const sayGoodbye = () => {
  if (link.open) {
    link.send(farewell);
    parted = true;
  }
};
let ready = false,
  over = false,
  frozen = false,
  contact = Date.now();
const queue = [],
  asked = new Map(),
  begin = defer(),
  up = defer();
const fresh = me.fresh && !fs.existsSync(DB); // only a brand-new slot may start without asking what the gateway holds
const link = dial({
  hub: me.hub,
  path: "/slot",
  token: me.token,
  up: () => {
    if (farewell) return sayGoodbye();
    if (ready) hello();
    else if (!fresh)
      link.send({ k: "boot", have: newest(), epoch: Number(readOr(`${HOME}/epoch`, -1)) });
  },
  message: (m) => {
    if (m.k !== "replaced") {
      contact = Date.now();
      thaw();
    }
    handle(m).catch((e) => note(`${m.k}: ${e.message ?? e}`));
  },
});
const NEWS = new Set(["step.done", "did", "brief", "note"]),
  said = []; // sent into a dead connection counts as not sent, so recent news is repeated after every reconnect; repeating it is harmless
const tell = (o) => {
    if (NEWS.has(o.k)) {
      said.push([Date.now(), o]);
      while (said[0] && Date.now() - said[0][0] > 30_000) said.shift();
    }
    if (!link.open) return void (NEWS.has(o.k) || queue.push(o));
    link.send(o);
  },
  note = (v) => tell({ k: "note", v: String(v).slice(0, 400) });
/** Resolves only once the gateway has stored it. */
const ask = (o, ms) =>
  new Promise((ok) => {
    const n = randomUUID();
    asked.set(n, ok);
    tell({ ...o, n });
    setTimeout(() => {
      asked.delete(n);
      ok(null);
    }, ms).unref();
  });
let hellos = 0;
const known = new Map();
const hello = () => {
  link.send({ k: "ready", t, spare: !!me.spare, version: me.version });
  for (const o of queue.splice(0)) link.send(o);
  if (!hellos++) return void said.forEach(([, o]) => link.send(o));
  for (const [, o] of said) link.send(o);
  for (const [id, row] of known) {
    watch(id);
    lastRun.delete(id);
    settle(row).catch((e) => note(e));
  }
};

for (const e of ["uncaughtException", "unhandledRejection"])
  process.on(e, (x) => {
    log(x);
    if (!over)
      link.send({
        k: "broken",
        why: String(x?.stderr || x?.message || x)
          .trim()
          .slice(0, 500),
      });
    setTimeout(() => process.exit(1), 100);
  });

// The gateway may replace us after 15 s of silence, so after 11 s without it we pause T3, the agent and every command.
// We go on only if it says we still own this thread. If it says we were replaced, we hand over what we know and stop for good.
const LEASE = 11_000;
let child;
const family = () => {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number)),
    all = [child.pid];
  for (let i = 0; i < all.length; i++) for (const [p, pp] of rows) if (pp === all[i]) all.push(p);
  return all;
};
const signal = (s) => {
  for (let i = 0; i < 2; i++)
    for (const p of family())
      try {
        process.kill(p, s);
      } catch {}
};
const thaw = () => {
  if (frozen && !over) {
    frozen = false;
    signal("SIGCONT");
    note("the gateway is back, agent continues");
  }
};
setInterval(() => {
  if (link.open && Date.now() - link.heard < 8000) contact = Math.max(contact, link.heard);
  if (child && !frozen && !over && Date.now() - contact > LEASE) {
    frozen = true;
    signal("SIGSTOP");
    log("lost the gateway, agent paused");
  }
}, 250);
async function replaced(m) {
  if (over) return;
  over = true;
  log("replaced by", JSON.stringify(m));
  if (child) {
    signal("SIGSTOP");
    signal("SIGKILL");
  }
  farewell = {
    k: "late",
    steps: [
      ...said
        .filter(([, o]) => o.k === "step.done")
        .map(([, o]) => ({ id: o.id, state: o.state, exit: o.exit, out: o.out, at: o.at })),
      ...[...open.values()].map((s) => ({
        id: s.id,
        state: s.exit === undefined ? "killed" : s.exit === 0 ? "done" : "failed",
        exit: s.exit ?? null,
        out: s.file ? tailOf(s.file) : (s.out ?? ""),
        at: Date.now(),
      })),
    ],
  };
  sayGoodbye();
  for (let i = 0; i < 300 && !parted; i++) await delay(100);
  await delay(800); // the news may have come on a connection that is already gone fs.rmSync(HOME, { recursive: true, force: true }); process.exit(0);
}

// ---------- the safety copy: T3's database, the agents' own sessions, and only the code the remote does not have ----------
function newest() {
  try {
    const d = new DatabaseSync(DB, { readOnly: true }),
      { s } = d.prepare("select max(sequence) s from orchestration_events").get();
    d.close();
    return s ?? 0;
  } catch {
    return -1;
  }
}
let packing = Promise.resolve(),
  packed = null,
  skipped = [];
const pack = (why) =>
  (packing = packing
    .catch(() => {})
    .then(async () => {
      if (over) return;
      const s = performance.now(),
        at = Date.now(),
        P = `${TMP}/pack`;
      fs.mkdirSync(`${P}/db`, { recursive: true });
      fs.rmSync(`${P}/db/statev2.sqlite`, { force: true });
      const isRepo = fs.existsSync(`${WORK}/.git`),
        work = isRepo ? await save(WORK, `${P}/work`) : String(newest()),
        key = `${newest()} ${work}`;
      if (key === packed) return;
      const d = new DatabaseSync(DB, { readOnly: true });
      await backup(d, `${P}/db/statev2.sqlite`);
      d.close();
      const c = new DatabaseSync(`${P}/db/statev2.sqlite`),
        { s: seq } = c.prepare("select max(sequence) s from orchestration_events").get();
      c.exec(
        "delete from auth_sessions; delete from auth_pairing_links; pragma journal_mode=delete; vacuum",
      );
      c.close();
      if (isRepo) skipped = JSON.parse(fs.readFileSync(`${P}/work/work.json`)).skipped;
      else fs.rmSync(`${P}/work`, { recursive: true, force: true });
      const keep = [
        "t3home/userdata/settings.json",
        "t3home/userdata/attachments",
        "t3home/cloud-seeded",
        ".claude/projects",
        ".codex/sessions",
        ...(isRepo ? [] : ["work"]),
      ].filter((f) => fs.existsSync(`${HOME}/${f}`));
      const { stdout } = await run(
          "tar",
          ["-cf", "-", "--exclude=node_modules", "-C", HOME, ...keep, "-C", TMP, "pack"],
          { encoding: "buffer", maxBuffer: 6e7 },
        ).catch((e) => {
          if (e.code === 1 && e.stdout?.length) return e;
          throw e; /* 1: a file changed while being read */
        }),
        z = await zip(stdout);
      packed = key;
      tell({
        k: "copy",
        why,
        seq,
        at,
        big: skipped.length,
        data: z.toString("base64"),
        ms: Math.round(performance.now() - s),
      });
    }));
async function putBack(data) {
  for (const f of ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"])
    fs.rmSync(`${BASE}/userdata/${f}`, { force: true });
  fs.rmSync(SESSION, { force: true });
  fs.writeFileSync(`${TMP}/copy.tar`, zlib.zstdDecompressSync(Buffer.from(data, "base64")));
  execFileSync("tar", ["-xf", `${TMP}/copy.tar`, "-C", HOME]);
  const P = `${HOME}/pack`;
  fs.mkdirSync(`${BASE}/userdata`, { recursive: true });
  fs.renameSync(`${P}/db/statev2.sqlite`, DB);
  const w = await restore(WORK, `${P}/work`, clone);
  fs.rmSync(P, { recursive: true });
  return w;
}
/** Every slot on this machine shares one copy of each repo's history, so a second thread on the same repo clones in moments. */
async function clone(url, dir, exists = false) {
  const seen = (v, percent) => tell({ k: "at", v, ...(percent === undefined ? {} : { percent }) });
  seen("clone");
  const cache = `/srv/t3cloud/cache/${createHash("sha1").update(url).digest("hex").slice(0, 16)}.git`;
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  await runSeen(
    "flock",
    [
      `${cache}.lock`,
      "sh",
      "-c",
      `if [ -d "$1" ]; then git -C "$1" fetch -q --prune origin; else rm -rf "$1.new"; git clone --progress --bare "$2" "$1.new" && git -C "$1.new" config remote.origin.fetch '+refs/heads/*:refs/heads/*' && mv "$1.new" "$1"; fi`,
      "sh",
      cache,
      url,
    ],
    (n) => seen("clone", n),
  );
  if (exists) fs.rmSync(dir, { recursive: true, force: true });
  await run("git", ["clone", "-q", cache, dir], { timeout: 600_000 });
  await git(dir, ["remote", "set-url", "origin", url]);
  seen("cloned");
}
/** Runs a slow git command and reports how far it is. */
const runSeen = (cmd, args, on) =>
  new Promise((ok, no) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "",
      last = 0;
    const timer = setTimeout(() => c.kill(), 900_000);
    c.stderr.on("data", (d) => {
      err = (err + d).slice(-4000);
      const n = /Receiving objects:\s+(\d+)%[^\r\n]*$/.exec(err)?.[1];
      if (n && Date.now() - last > 350) {
        last = Date.now();
        on(Number(n));
      }
    });
    c.on("error", no);
    c.on("close", (code) => {
      clearTimeout(timer);
      code
        ? no(
            Object.assign(new Error(`${cmd} failed`), {
              stderr: err
                .split(/[\r\n]+/)
                .filter(
                  (l) =>
                    l &&
                    !/^(remote: )?(Counting|Compressing|Receiving|Resolving|Enumerating|Total)/.test(
                      l,
                    ),
                )
                .slice(-6)
                .join("\n"),
            }),
          )
        : ok();
    });
  });
let working = false,
  due,
  cost = 40;
const packSoon = () => {
  if (working && !due)
    due = setTimeout(
      async () => {
        const s = performance.now();
        await pack("step").catch((e) => note(`copy: ${e.message}`));
        cost = performance.now() - s;
        due = null;
      },
      Math.max(400, cost * 4),
    );
};
setInterval(
  () =>
    working &&
    fs.open(`${DB}-wal`, "r+", (e, fd) => e || fs.fdatasync(fd, () => fs.close(fd, () => {}))),
  1000,
).unref(); // T3 trades the last writes for speed; a power cut must not cost them

// ---------- every step an agent takes ----------
const open = new Map(),
  late = [];
let story,
  oldSteps = [],
  root = null,
  moved = false;
const words = (s) => String(s).replace(/['"\\\s]/g, ""),
  tailOf = (f, n = 3000) => {
    try {
      const { size } = fs.statSync(f),
        fd = fs.openSync(f, "r"),
        b = Buffer.alloc(Math.min(n, size));
      fs.readSync(fd, b, 0, b.length, size - b.length);
      fs.closeSync(fd);
      return b.toString("utf8");
    } catch {
      return "";
    }
  };
/** T3 says "removed" for an archived thread too, so only its own record of a deletion counts. */
function deleted(id) {
  try {
    const d = new DatabaseSync(DB, { readOnly: true }),
      r = d
        .prepare(
          "select json_extract(payload_json,'$.deletedAt') t from orchestration_v2_projection_threads where thread_id=?",
        )
        .get(id);
    d.close();
    return !!r?.t;
  } catch {
    return false;
  }
}
function threadOf(session) {
  try {
    const d = new DatabaseSync(DB, { readOnly: true }),
      r = d
        .prepare(
          "select thread_id t from orchestration_v2_projection_provider_threads where json_extract(payload_json,'$.nativeThreadRef.nativeId')=?",
        )
        .get(session);
    d.close();
    return r?.t ?? root;
  } catch {
    return root;
  }
}
const short = (v, n = 6000) => {
  const s = JSON.stringify(v ?? {});
  if (s.length <= n) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k,
      typeof x === "string" && x.length > 1500
        ? `${x.slice(0, 1500)}…`
        : JSON.stringify(x)?.length > 2000
          ? "…"
          : x,
    ]),
  );
};
const say = (event, text) => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});
const told = new Set();
async function hook(agent, j) {
  const event = j.hook_event_name,
    thread = threadOf(j.session_id);
  if (event === "UserPromptSubmit") {
    // the first prompt after a crash carries the record; T3 itself decides when to continue
    if (!story && moved && !told.has(thread)) {
      told.add(thread);
      return say(
        event,
        `This conversation now continues on a fresh machine. The code is as you left it, including uncommitted work. Programs you had started are gone, and so are large ignored folders such as node_modules: install again if you need them.${skipped.length ? ` These files were too large to bring along: ${skipped.slice(0, 5).join(", ")}.` : ""}`,
      );
    }
    if (!story || me.plain || told.has(thread)) return;
    told.add(thread);
    const mine = oldSteps.filter((s) => s.thread === thread || !s.thread);
    const b = await brief({ steps: mine, story, cwd: j.cwd ?? WORK, skipped });
    tell({ k: "brief", thread, ...b });
    return say(event, b.text);
  }
  if (event === "PreToolUse") {
    const s = {
      id: j.tool_use_id,
      thread,
      agent,
      tool: j.tool_name,
      kind: kindOf(j.tool_name, j.tool_input),
      input: short(j.tool_input),
      cwd: j.cwd,
      at: Date.now(),
      full: j.tool_input,
    };
    const { full, ...row } = s;
    open.set(s.id, s);
    if (s.kind === "read") tell({ k: "step", s: row });
    else {
      if (s.kind === "outside")
        await Promise.race([pack("before step").catch(() => {}), delay(5000)]); // nothing reaches the world before the work that led to it is safe
      const r = await ask({ k: "step", s: row }, 40_000);
      if (!r || over) {
        open.delete(s.id);
        throw new Error("not recorded");
      }
      if (r.hold) {
        open.delete(s.id);
        return {
          hookSpecificOutput: {
            hookEventName: event,
            permissionDecision: "deny",
            permissionDecisionReason: r.hold,
          },
        };
      }
    }
    const news = late.splice(0);
    return news.length ? say(event, news.join("\n")) : undefined;
  }
  if (/^PostToolUse/.test(event)) {
    const s = open.get(j.tool_use_id);
    open.delete(j.tool_use_id);
    if (s) {
      recent.set(s.id, s);
      setTimeout(() => recent.delete(s.id), 60_000).unref();
    }
    const r = j.error ?? j.tool_response,
      out =
        typeof r === "string"
          ? r
          : r?.stdout !== undefined
            ? `${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`
            : JSON.stringify(r ?? ""),
      exit = s?.exit ?? /^Exit code (\d+)/.exec(j.error ?? "")?.[1] ?? null;
    tell({
      k: "step.done",
      id: j.tool_use_id,
      state: event === "PostToolUseFailure" ? "failed" : "done",
      exit: exit === null ? null : Number(exit),
      out: s?.kind === "read" ? out.slice(-300) : out.slice(-3000),
      at: Date.now(),
    });
    packSoon();
  }
}
/** Told by the shell wrapper: where a command writes, and how it ended, even if the agent never hears it. */
function shell(p) {
  const pid = p.get("pid"),
    code = p.get("code");
  if (code) {
    const s = [...open.values()].find((x) => x.pid === pid);
    if (s) {
      s.exit = Number(code);
      tell({
        k: "step.done",
        id: s.id,
        state: s.exit ? "failed" : "done",
        exit: s.exit,
        out: s.file ? tailOf(s.file) : "",
        at: Date.now(),
      });
    }
    return;
  }
  const cmd = words(p.get("command")),
    s = [...open.values()].find(
      (x) => x.tool === "Bash" && !x.pid && cmd.includes(words(x.full?.command)),
    );
  if (!s) return;
  s.pid = pid;
  const f = p.get("out");
  if (f?.startsWith("/") && fs.existsSync(f)) s.file = f;
}
setInterval(() => {
  for (const s of open.values())
    if (s.file) {
      const size = fs.statSync(s.file, { throwIfNoEntry: false })?.size ?? 0;
      if (size !== (s.size ?? 0)) {
        s.size = size;
        tell({ k: "out", id: s.id, bytes: size, out: tailOf(s.file) });
      }
    }
}, 400).unref();
/** Codex's hooks do not say how a command ended. T3's events do. */
function commandSeen(i) {
  const id = i?.type === "command_execution" ? i.nativeItemRef?.nativeId : null,
    s = id && (open.get(id) ?? recent.get(id));
  if (!s || s.agent !== "codex") return;
  const code = i.exitCode ?? null;
  if (code !== null && s.exit === undefined) {
    s.exit = code;
    tell({
      k: "step.done",
      id,
      state: code ? "failed" : "done",
      exit: code,
      out: "",
      at: Date.now(),
    });
  }
}
const recent = new Map();
const hooks = http.createServer((q, r) => {
  let b = "";
  q.on("data", (d) => (b += d)).on("end", async () => {
    try {
      if (q.url === "/shell") {
        shell(new URLSearchParams(b));
        return r.end();
      }
      const o = await hook(q.url.slice(1), JSON.parse(b));
      r.setHeader("content-type", "application/json");
      r.end(o ? JSON.stringify(o) : "");
    } catch (e) {
      note(`hook: ${e.message}`);
      r.statusCode = 503;
      r.end();
    }
  });
});
await new Promise((ok) => hooks.listen(0, "127.0.0.1", ok));

// ---------- start: ask first, restore if the gateway holds something newer, then ordinary T3 ----------
if (!fresh) {
  const m = await begin;
  mark("asked");
  if (m.data) {
    const w = await putBack(m.data);
    skipped = w?.skipped ?? [];
    moved = true;
    mark("restored");
    tell({ k: "at", v: "restored" });
  }
  story = m.story;
  oldSteps = m.steps ?? [];
  root = m.thread ?? null;
}
fs.writeFileSync(`${HOME}/epoch`, String(me.epoch)); // a folder counts only if it belongs to the run just before this one
const PORT = 4100 + (hooks.address().port % 20000),
  URL_ = `http://127.0.0.1:${PORT}`,
  NODE_BIN = path.dirname(process.execPath);
fs.writeFileSync(
  `${HOME}/.codex/config.toml`,
  `model = "gpt-6-luna"\nmodel_provider = "t3cloud"\ncheck_for_update_on_startup = false\n[model_providers.t3cloud]\nname = "T3 Cloud"\nbase_url = "${me.hub}/model/openai/v1"\nenv_key = "T3_CLOUD_TOKEN"\nwire_api = "responses"\n[shell_environment_policy]\ninherit = "all"\nignore_default_excludes = true\nset = { BASH_ENV = "${CLOUD}/bashenv" }\n`,
);
const env = {
  ...process.env,
  HOME,
  USER: "user",
  PATH: `${NODE_BIN}:/usr/local/bin:/usr/bin:/bin`,
  T3CODE_NO_BROWSER: "1",
  T3CODE_NO_TELEMETRY: "1",
  DO_NOT_TRACK: "1",
  T3_CLOUD_HOOK: `http://127.0.0.1:${hooks.address().port}`,
  CLAUDE_CODE_SHELL_PREFIX: `${CLOUD}/sh`,
  ANTHROPIC_BASE_URL: `${me.hub}/model/anthropic`,
  ANTHROPIC_AUTH_TOKEN: me.token,
  T3_CLOUD_TOKEN: me.token,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  GH_TOKEN: "t3-cloud",
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  ...(me.google === "key" ? { GOOGLE_GEMINI_BASE_URL: `${me.hub}/model/gemini` } : {}),
};
const early =
  fresh && me.project?.repo && !fs.existsSync(`${WORK}/.git`)
    ? clone(me.project.repo, WORK, true).then(
        () => null,
        (e) => e,
      )
    : null; // the repository is copied while T3 starts
let stopping = false;
child = spawn(
  T3,
  ["serve", "--base-dir", BASE, "--host", "127.0.0.1", "--port", String(PORT), "--no-browser"],
  { cwd: HOME, env, stdio: ["ignore", "ignore", "inherit"] },
);
child.on("exit", (c) => {
  if (!stopping && !over) {
    log("t3 exited", c);
    process.exit(1);
  }
});
const stuck = setTimeout(() => {
  log("T3 did not come up");
  process.exit(1);
}, 40_000);
for (;;) {
  try {
    if ((await fetch(`${URL_}/.well-known/t3/environment`)).ok) break;
  } catch {}
  await delay(25);
}
mark("t3");
const post = async (p, init) => {
  const r = await fetch(URL_ + p, { method: "POST", ...init });
  if (!r.ok) throw new Error(`${p} ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};
const pairCode = async () =>
  /\/pair#token=([\w-]+)/.exec(
    (await run(T3, ["pair", "--label", "cloud", "--base-dir", BASE], { cwd: BASE, env })).stdout,
  )[1];
async function pair() {
  const x = await post("/oauth/token", {
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: await pairCode(),
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  fs.writeFileSync(SESSION, x.access_token, { mode: 0o600 });
  return x.access_token;
}
let bearer = fs.existsSync(SESSION) ? fs.readFileSync(SESSION, "utf8") : await pair();
const ticket = () =>
  post("/api/auth/websocket-ticket/rpc", { headers: { authorization: `Bearer ${bearer}` } }).then(
    (x) => x.ticket,
  );
const connect = async (onframe, tk) => {
  const ws = new WebSocket(
    `ws://127.0.0.1:${PORT}/ws?orchestrationProtocol=2&wsTicket=${tk ?? (await ticket())}`,
  );
  ws.onmessage = ({ data }) => {
    for (const f of [JSON.parse(data)].flat())
      f._tag === "Ping" ? ws.send('{"_tag":"Pong"}') : onframe(f, ws);
  };
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = no;
  });
  return ws;
};
const first = await ticket().catch(async () => {
  bearer = await pair();
  return ticket();
});
let n = 0;
const calls = new Map(),
  subs = new Map();
const local = await connect((f, ws) => {
  const id = String(f.requestId);
  if (f._tag === "Chunk") {
    ws.send(JSON.stringify({ _tag: "Ack", requestId: f.requestId }));
    subs.get(id)?.(f.values, id);
  }
  if (f._tag === "Exit") {
    calls.get(id)?.(f.exit);
    calls.delete(id);
    subs.delete(id);
  }
}, first);
local.onclose = () => {
  if (!stopping && !over) process.exit(1);
};
const request = (tag, payload) => {
  const id = String(++n);
  local.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  return id;
};
const raw = (tag, payload) => new Promise((ok) => calls.set(request(tag, payload), ok));
const call = async (tag, payload) => {
  const e = await raw(tag, payload);
  if (e?._tag !== "Success") throw new Error(`${tag} ${JSON.stringify(e).slice(0, 300)}`);
  return e.value;
};
const stream = (tag, payload, on) => {
    const id = request(tag, payload);
    subs.set(id, on);
    return id;
  },
  drop = (id) => {
    subs.delete(id);
    local.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
  };
const seeded = () => {
  try {
    return JSON.parse(fs.readFileSync(`${BASE}/cloud-seeded`, "utf8"));
  } catch {
    return null;
  }
};
if (!seeded()) {
  await call("server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "replay",
      instance: {
        driver: "acpRegistry",
        displayName: "Replay",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [`${CLOUD}/agent/dev-replay-agent.ts`],
        },
      },
    },
  });
  fs.writeFileSync(`${BASE}/cloud-seeded`, "[]");
}
var signedIn = false;
if (me.google) await google();
if (me.settings)
  await call("server.updateSettings", { patch: me.settings }).catch((e) =>
    note(`settings: ${e.message}`),
  );
// ---------- Antigravity: Google's own program, signed in once on this machine and shared only by the threads on it ----------
async function google(again = false) {
  const agy = "/usr/local/bin/agy",
    dir = `${BASE}/userdata/providers/antigravity/${createHash("sha256").update("antigravity").digest("hex")}`,
    kept = "/srv/t3cloud/google",
    signIn = /token|creds|oauth|login/i;
  if (!fs.existsSync(agy)) return note("this machine has no Antigravity yet");
  const files = (d, at = "") =>
      fs
        .readdirSync(`${d}/${at}`, { withFileTypes: true })
        .flatMap((f) =>
          f.isDirectory()
            ? at.split("/").length < 3
              ? files(d, `${at}${f.name}/`)
              : []
            : f.isFile() && signIn.test(f.name)
              ? [at + f.name]
              : [],
        ),
    carry = (from, to) => {
      if (fs.existsSync(from))
        for (const f of files(from)) {
          fs.mkdirSync(path.dirname(`${to}/${f}`), { recursive: true, mode: 0o700 });
          fs.copyFileSync(`${from}/${f}`, `${to}/${f}`);
          fs.chmodSync(`${to}/${f}`, 0o600);
        }
    };
  if (me.google === "account") carry(kept, dir);
  if (again)
    return void call("server.refreshProviders", { instanceId: "antigravity" }).catch((e) =>
      note(`antigravity: ${e.message}`),
    );
  await call("server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: "antigravity",
      instance: {
        driver: "antigravity",
        enabled: true,
        config: {
          binaryPath: agy,
          ...(me.google === "key"
            ? { authMethod: "gemini-api-key", apiKey: me.token }
            : { authMethod: "oauth-personal" }),
        },
      },
    },
  }).catch((e) => note(`antigravity: ${e.message}`));
  let last = "";
  stream("subscribeServerConfig", {}, (values) => {
    for (const v of values) {
      const p = (v.config?.providers ?? v.payload?.providers ?? []).find(
        (x) => x.instanceId === "antigravity",
      );
      if (!p || p.status === "checking") continue;
      const key = JSON.stringify([p.status, p.auth, p.models?.map((m) => m.slug)]);
      if (key === last) continue;
      last = key;
      if (me.google === "account") {
        if (p.auth?.status === "authenticated") carry(dir, kept);
        else if (p.auth?.status === "unauthenticated" && signedIn)
          fs.rmSync(kept, { recursive: true, force: true });
        signedIn = p.auth?.status === "authenticated";
      }
      if (me.role !== "builder") tell({ k: "provider", v: p });
    }
  });
}
async function project(p) {
  // a thread's project arrives with its first message
  const have = seeded();
  if (!p || have.includes(p.id)) return;
  const failed = await early;
  if (p.repo && failed && !failed.told) {
    failed.told = true;
    throw failed;
  }
  if (p.repo && !fs.existsSync(`${WORK}/.git`)) {
    const s = performance.now();
    await clone(p.repo, WORK, true);
    note(`cloned ${p.title} in ${Math.round(performance.now() - s)} ms`);
  }
  await call("projects.mutate", {
    type: "project.create",
    commandId: `cloud-${p.id}`,
    projectId: p.id,
    title: p.title,
    workspaceRoot: WORK,
  });
  fs.writeFileSync(`${BASE}/cloud-seeded`, JSON.stringify([...have, p.id]));
}

/** The project, whatever it takes: a copy can fail for a moment, such as while the gateway restarts. */
async function openProject(p) {
  for (let i = 0; ; i++)
    try {
      return await project(p);
    } catch (e) {
      note(`project, try ${i + 1}: ${e.stderr || e.message}`);
      if (i < 2) {
        await delay(1500 * (i + 1));
        continue;
      }
      const locked =
        /permission denied|authentication|not found|could not read from remote|access rights/i.test(
          `${e.stderr} ${e.message}`,
        );
      throw new Error(
        locked
          ? `T3 Cloud can't open the repository for ${p?.title}. Check that it has been given access to ${p?.repo}.`
          : `T3 Cloud couldn't get a copy of ${p?.title}. Please send your message again.`,
      );
    }
}
/** Puts the checkout on the branch asked for, and starts a new one there if a name was given. Work that is already going is left alone. */
async function branch(ref, make) {
  if (!fs.existsSync(`${WORK}/.git`)) return;
  const now = () => git(WORK, ["rev-parse", "--abbrev-ref", "HEAD"], {}, true);
  if (ref && (await now()) !== ref && (await now()) !== make) {
    await git(WORK, ["fetch", "-q", "origin", ref]).catch(() => {});
    await git(WORK, ["checkout", "-q", ref]).catch(() => {
      throw new Error(
        `The branch ${ref} is not on the remote. Push it first, or leave the branch out.`,
      );
    });
  }
  if (make && (await now()) !== make) await git(WORK, ["checkout", "-q", "-B", make]);
}

/** A checkout for a sub-agent that starts exactly as its parent's is now: same commits, and uncommitted edits still uncommitted. */
async function workspace(w) {
  const dir = `${BASE}/worktrees/work/${w.id}`,
    name = `t3/${w.id.slice(0, 8)}`;
  if (fs.existsSync(`${dir}/.git`))
    return { type: "existing_worktree", worktreePath: dir, branch: name };
  const f = `${TMP}/${w.id}.bundle`;
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(f, Buffer.from(w.data, "base64"));
  const take = () =>
    git(WORK, ["fetch", "-q", "--no-tags", f, `+refs/*:refs/t3/cloud-in/${w.id}/*`]);
  await take()
    .catch(async () => {
      await git(WORK, ["fetch", "-q", "origin"]);
      await take();
    })
    .catch(() => {
      throw new Error(
        "The cloud copy of this repository lacks commits this work builds on. Push the branch, then try again.",
      );
    });
  await git(WORK, ["worktree", "add", "-q", "-b", name, dir, w.snapshot]);
  await git(dir, ["reset", "-q", w.tip]);
  await git(WORK, ["update-ref", `refs/t3/cloud-work/${w.id}`, w.snapshot]);
  for (const r of (
    await git(WORK, ["for-each-ref", "--format=%(refname)", `refs/t3/cloud-in/${w.id}`])
  )
    .split("\n")
    .filter(Boolean))
    await git(WORK, ["update-ref", "-d", r]);
  fs.rmSync(f, { force: true });
  return { type: "existing_worktree", worktreePath: dir, branch: name };
}

// ---------- copy out ----------
const watched = new Map(),
  buffer = new Map(),
  EVENTS = { requestCompletionMarker: true, acceptTextDeltas: true };
const flushEvents = (thread) => {
  const b = buffer.get(thread);
  buffer.delete(thread);
  if (b?.length) tell({ k: "events", thread, v: b });
};
function watch(thread, show = true) {
  // one full copy, then only what changes
  if (watched.has(thread)) drop(watched.get(thread));
  buffer.delete(thread);
  watched.set(
    thread,
    stream("orchestration.subscribeThread", { threadId: thread, ...EVENTS }, (values) => {
      for (const v of values) {
        if (v.kind === "snapshot") {
          buffer.delete(thread);
          tell({ k: "history", thread, v, show });
        } else if (v.sequence !== undefined) {
          if (!buffer.has(thread)) {
            buffer.set(thread, []);
            setTimeout(flushEvents, 60, thread);
          }
          buffer.get(thread).push(v);
          if (v.kind === "event") {
            commandSeen(v.event?.payload);
            packSoon();
          }
        }
      }
    }),
  );
}
const lastRun = new Map(),
  resting = new Map(),
  active = new Set();
async function settle(row) {
  // says which messages have a finished run, so the gateway stops guarding them
  const key = `${row.latestRunId} ${row.status} ${row.activeRunId}`;
  if (lastRun.get(row.id) === key) return;
  lastRun.set(row.id, key);
  row.activeRunId ? active.add(row.id) : active.delete(row.id);
  working = active.size > 0;
  if (row.activeRunId) {
    clearTimeout(resting.get(row.id));
    return tell({ k: "busy" });
  }
  // Right after a restart T3 closes the interrupted turn, then continues it in a new one. Do not call that finished.
  if (
    performance.now() - t0 < 30_000 &&
    ["cancelled", "interrupted"].includes(row.status) &&
    !resting.has(row.id)
  )
    return void resting.set(
      row.id,
      setTimeout(() => {
        lastRun.delete(row.id);
        settle(row).catch(() => {});
      }, 12_000),
    );
  if (!row.latestRunId) return;
  const { runs } = await call("orchestration.getThreadProjection", {
    threadId: row.id,
    fields: ["runs"],
  });
  flushEvents(row.id);
  if (runs.some((r) => r.status === "queued" && r.queueHeld)) {
    note("released a held message");
    lastRun.delete(row.id);
    return void call("orchestration.dispatchCommand", {
      type: "queue.resume",
      commandId: randomUUID(),
      threadId: row.id,
    }).catch((e) => note(`resume failed ${e}`));
  }
  await pack("finished").catch((e) => note(`copy failed ${e}`));
  tell({
    k: "finished",
    thread: row.id,
    idle: !working,
    messages: runs
      .filter((r) => ["completed", "failed", "cancelled", "interrupted"].includes(r.status))
      .map((r) => r.userMessageId),
    runs: runs.map((r) => r.status),
  });
}
/** A thread left the active list: deleted, or only archived. */
async function left(id) {
  if (deleted(id)) {
    known.delete(id);
    tell({ k: "removed", thread: id });
    return pack("message");
  }
  const thread = (await call("orchestration.getArchivedShellSnapshot", {})).threads.find(
    (t) => t.id === id,
  );
  if (thread) {
    tell({ k: "shell", v: { kind: "thread.updated", location: "archive", thread } });
    await pack("message");
  }
}
const rowSeen = (v) => {
  root ??= v.thread.id;
  known.set(v.thread.id, v.thread);
  tell({ k: "shell", v });
  if (!watched.has(v.thread.id)) watch(v.thread.id);
  settle(v.thread).catch((e) => note(e));
};
await new Promise((ok) =>
  stream("orchestration.subscribeShell", { requestCompletionMarker: true }, (values) => {
    for (const v of values) {
      if (v.kind === "snapshot")
        for (const thread of v.snapshot.threads)
          rowSeen({ kind: "thread.updated", location: "active", thread });
      if (v.kind === "thread.updated") rowSeen(v);
      if (v.kind === "thread.removed")
        left(v.threadId).catch((e) => note(`left the list: ${e.message}`));
      if (v.kind === "synchronized") ok();
    }
  }),
);
if (me.role === "builder") {
  // the list of agents and models every app shows
  for (let i = 0; i < 240; i++) {
    const v = await call("server.getConfig", {}),
      p = Object.fromEntries((v.providers ?? []).map((x) => [x.instanceId, x]));
    if (
      (p.replay?.models?.length &&
        p.claudeAgent?.status === "ready" &&
        p.codex?.status === "ready" &&
        p.antigravity &&
        p.antigravity.status !== "checking") ||
      i === 239
    ) {
      tell({ k: "config", v });
      note(
        `agents: ${Object.values(p)
          .map((x) => `${x.instanceId}=${x.status}${x.message ? ` (${x.message})` : ""}`)
          .join(", ")}`.slice(0, 390),
      );
      break;
    }
    await delay(250);
  }
}

// ---------- pass in ----------
const remote = new Map(),
  live = new Map(); // one local connection per app, for files, terminals and git
const at = (s) => `"${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=["/])`,
  swapPath = (o, from, to) =>
    from ? JSON.parse(JSON.stringify(o).replace(new RegExp(at(from), "g"), `"${to}`)) : o,
  inward = (o, root) => {
    let used = root;
    return [
      root
        ? JSON.parse(
            JSON.stringify(o).replace(
              new RegExp(at(root).replace("(?=", "(@[\\w-]+)?(?="), "g"),
              (_, k) => ((used = root + (k ?? "")), `"${WORK}`),
            ),
          )
        : o,
      used,
    ];
  }; // apps know the project by one address, whichever machine holds it
async function handle(m) {
  if (m.k === "replaced") return replaced(m);
  if (m.k === "start") return begin.ok(m);
  if (m.k === "ok" || m.k === "hold") {
    asked.get(m.n)?.(m.k === "hold" ? { hold: m.why } : {});
    return void asked.delete(m.n);
  }
  if (m.k === "late") {
    const s = oldSteps.find((x) => x.id === m.step.id);
    if (s) {
      Object.assign(
        s,
        m.step.state === "killed"
          ? { out: m.step.out || s.out, lateAt: m.step.at }
          : { state: m.step.state, exit: m.step.exit, out: m.step.out || s.out, ended: m.step.at },
      );
      if (!told.has(s.thread)) return;
    }
    return void late.push(m.text);
  } // not told yet: it goes straight into the record
  if (m.k === "file") {
    const d = `${BASE}/userdata/attachments`;
    fs.mkdirSync(d, { recursive: true });
    return fs.writeFileSync(`${d}/${path.basename(m.name)}`, Buffer.from(m.data, "base64"));
  }
  await up;
  if (m.k === "do") {
    working = true;
    try {
      await openProject(m.project);
      if (
        m.ref &&
        fs.existsSync(`${WORK}/.git`) &&
        (await git(WORK, ["rev-parse", "--abbrev-ref", "HEAD"], {}, true)) !== m.ref
      )
        await git(WORK, ["checkout", "-q", m.ref]).catch((e) =>
          note(`branch ${m.ref}: ${e.message}`),
        );
    } catch (e) {
      return tell({
        k: "did",
        id: m.id,
        exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: e.message }] },
      });
    }
    const exit = await raw(m.tag, m.payload);
    tell({ k: "did", id: m.id, exit });
    return pack("message");
  }
  if (m.k === "google") return google(true);
  if (m.k === "want") return watch(m.thread, false);
  if (m.k === "bye") {
    (await remote.get(m.c))?.close();
    for (const k of live.keys()) if (k.startsWith(`${m.c} `)) live.delete(k);
    return void remote.delete(m.c);
  }
  if (m.k === "rpc") {
    if (m.project)
      await project(m.project).catch((e) => note(`project for ${m.f.tag}: ${e.message}`)); // asked about before any thread used this machine
    const key = `${m.c} ${JSON.stringify(m.f.id)}`;
    if (m.f._tag === "Request") {
      if (live.has(key)) return;
      live.set(key, m.root);
    } // still running from before a nap
    if (!remote.has(m.c))
      remote.set(
        m.c,
        connect((f) => {
          const k = `${m.c} ${JSON.stringify(f.requestId)}`,
            was = live.get(k);
          if (f._tag === "Exit") live.delete(k);
          tell({ k: "rpc", c: m.c, f: was ? swapPath(f, WORK, was) : f });
        }),
      );
    const [inside, used] = inward(m.f, m.root);
    if (m.f._tag === "Request") live.set(key, used);
    return (await remote.get(m.c)).send(JSON.stringify(inside)); // answers use the address the question used
  }
  if (m.k === "http" && m.path === "/changes") {
    const { changes } = await import("./changes.mjs"),
      c = await changes(known.get(m.thread)?.worktreePath ?? WORK, git).catch(
        (e) => void note(`changes: ${e.message}`),
      );
    return tell({
      k: "http",
      id: m.id,
      status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify(
          c ? { stat: c.stat, tooBig: !!c.tooBig, patch: c.patch?.toString("base64") ?? null } : {},
        ),
      ).toString("base64"),
    });
  }
  if (m.k === "http") {
    const { proxy } = await import("./link.mjs");
    return tell({
      k: "http",
      id: m.id,
      ...(await proxy(m, { url: URL_, pairCode, project: openProject, branch, workspace })),
    });
  }
  if (m.k === "sleep") {
    await pack("sleep");
    tell({ k: "slept" });
    stopping = true;
    over = true;
    signal("SIGTERM");
    await delay(400);
    process.exit(0);
  }
}
clearTimeout(stuck);
mark("ready");
ready = true;
fs.writeFileSync(`/run/t3cloud/${me.name}.ready`, "");
up.ok();
if (link.open) hello();
if (me.spare || me.name.startsWith("r-"))
  import("./link.mjs").then((l) => l.prepare(URL_, pairCode)); // another machine may hand work to this one
if (me.cloud)
  call("peerLinks.link", { url: me.hub, pairingCode: me.cloud, access: "full-access" }).then(
    () => mark("linked"),
    (e) => note(`cloud link: ${e.message}`),
  ); // so this thread can hand work to the user's other machines here
