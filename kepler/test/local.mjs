import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import * as NodeReadline from "node:readline";
import { create, edit, recount, plan, report } from "../study.mjs";

import { assignments, catalog, checkRoutes, checkLimit, setLimit } from "../catalog.mjs";

const dir = NodePath.join(import.meta.dirname, "..");
const csv = NodeFS.readFileSync(NodePath.join(dir, "paired-24.csv"), "utf8");
const sample = { title: "Study", question: "Check", kind: "paired", text: csv };
NodeTest.test("distinguishes fixed errors from net reduction", () => {
  const counts = recount(csv);
  NodeAssert.deepEqual(counts.groups.introduced, ["C07", "C19"]);
  NodeAssert.deepEqual(
    [counts.n, counts.before, counts.after, counts.corrected, counts.reduction],
    [24, 8, 4, 75, 50],
  );
});
NodeTest.test("rejects missing pairs, duplicate IDs and invalid values", () => {
  for (const rows of ["", "case,1", "case,0,1\ncase,1,1", "case,0,2", "case,1,0,0", "=a,1,0"]) {
    NodeAssert.throws(() => recount("id,initialError,finalError\n" + rows));
  }
});
NodeTest.test("undefined relative change and net increase are handled", () => {
  const header = "id,initialError,finalError\n";
  NodeAssert.equal(recount(header + "a,0,1").reduction, null);
  NodeAssert.equal(recount(header + "a,1,1\nb,0,1").reduction, -100);
});
NodeTest.test("source edits preserve the old draft, counts and all decisions", () => {
  const s = create(sample);
  edit(s, { action: "draft", text: "Saved" });
  edit(s, { action: "revise", text: csv.replace("C19,0,1", "C19,0,0") });
  NodeAssert.equal(s.sources[1].counts.reduction, 62.5);
  NodeAssert.equal(s.sources[0].counts.reduction, 50);
  NodeAssert.equal(s.draftSource, 1);
  NodeAssert.equal(s.decisions[0].revision, 1);
  NodeAssert.throws(() => edit(s, { action: "revise", text: s.sources[1].text }));
});
NodeTest.test("only explicit model selections may run and one instance can fill both roles", () => {
  const route = { instanceId: "test", model: "m" };
  const study = create(sample);
  const split = (routes) => plan(study, { mode: "Split", routes });
  NodeAssert.throws(() => split([route]));
  NodeAssert.throws(() => split([route, { ...route, model: "" }]));
  NodeAssert.throws(() => split([route, { ...route, instanceId: "../x" }]));
  NodeAssert.deepEqual(
    split([route, route]).routes.map((r) => r.role),
    ["Analyst", "Critic"],
  );
});
async function open(home) {
  const child = NodeChildProcess.spawn(process.execPath, [NodePath.join(dir, "start.mjs")], {
    env: { ...process.env, KEPLER_HOME: home, KEPLER_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  for await (const line of NodeReadline.createInterface({ input: child.stdout })) {
    if (!line.startsWith("http://")) continue;
    const url = new URL(line);
    return {
      async post(data, overrides = {}) {
        const res = await fetch(url.origin + "/api", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: url.origin,
            Authorization: "Bearer " + url.hash.slice(1),
            ...overrides,
          },
          body: JSON.stringify(data),
        });
        return [res.status, await res.json()];
      },
      async close() {
        const exit = NodeEvents.once(child, "exit");
        child.kill();
        await exit;
      },
    };
  }
  throw new Error("Local server failed to start");
}
NodeTest.test("private local API, version conflicts, opt-in and restart persistence", async () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kepler-local-"));
  let server;
  try {
    server = await open(home);
    for (const override of [{ Authorization: "" }, { Origin: "https://other.invalid" }])
      NodeAssert.equal((await server.post({ action: "list" }, override))[0], 403);
    for (const action of ["pair", "providers"])
      NodeAssert.equal((await server.post({ action }))[0], 400);
    const [, s] = await server.post({ action: "create", ...sample });
    const { id, version } = s;
    NodeAssert.equal((await server.post({ id, version, action: "run", confirm: true }))[0], 400);
    NodeAssert.equal((await server.post({ id, version, action: "draft", text: "Kept" }))[0], 200);
    NodeAssert.equal((await server.post({ id, version, action: "draft", text: "Stale" }))[0], 400);
    const [, current] = await server.post({ id, action: "get" });
    NodeAssert.equal(
      (await server.post({ id, version: current.version, action: "limit", limit: 2 }))[0],
      200,
    );
    await server.close();
    server = await open(home);
    const [, fresh] = await server.post({ id, action: "get" });
    NodeAssert.equal(fresh.assignmentLimit, 2);
    NodeAssert.equal(fresh.draft, "Kept");
    NodeAssert.equal(fresh.decisions.length, 1);
  } finally {
    await server?.close();
    NodeFS.rmSync(home, { force: true, recursive: true });
  }
});

NodeTest.test("export flags unsupported quotes and contains no active markup from readers", () => {
  const study = create(sample, true);
  study.runs[0].results[0].quote = "missing";
  study.runs[0].results[0].claim = "![tracking](https://example.invalid)<img>";
  edit(study, { action: "hold" });
  const md = report(study);
  NodeAssert.match(md, /Review is on hold/);
  NodeAssert.match(md, /Quote missing from source/);
  NodeAssert.match(md, /Exact text located/);
  NodeAssert.doesNotMatch(md, /!\[tracking\]|<img>/);
});

const snapshot = (patch = {}) =>
  catalog({
    providers: [
      {
        instanceId: "local",
        driver: "reader",
        status: "ready",
        auth: "unknown",
        enabled: true,
        installed: true,
        available: true,
        supervised: true,
        models: [
          { slug: "one", name: "One", blocked: false },
          { slug: "two", name: "Two", blocked: true },
        ],
        ...patch,
      },
    ],
  });
NodeTest.test("provider checks reject unavailable, swapped and unlisted destinations", () => {
  const [provider] = snapshot();
  const request = [{ revision: provider.revision }];
  const run = { routes: [{ instanceId: "local", model: "one" }] };
  checkRoutes(run, request, [provider]);
  for (const patch of [
    { installed: false },
    { auth: "unauthenticated" },
    { enabled: false },
    { available: false },
    { supervised: false },
    { status: "error" },
    { status: "disabled" },
  ]) {
    const next = snapshot(patch);
    NodeAssert.ok(next[0].blocked);
    NodeAssert.throws(() => checkRoutes(run, [next[0]], next));
  }
  for (const patch of [
    { driver: "another" },
    { auth: "authenticated" },
    { endpoint: "https://another.invalid" },
    { models: [] },
  ]) {
    NodeAssert.throws(() => checkRoutes(run, request, snapshot(patch)), /changed/);
  }
  NodeAssert.throws(() => checkRoutes(run, request, []), /unavailable/);
  for (const model of ["two", "other"]) {
    run.routes[0].model = model;
    NodeAssert.throws(() => checkRoutes(run, request, [provider]), /Model unavailable/);
  }
  const fallback = snapshot({ models: [] });
  checkRoutes(run, fallback, fallback);
});
NodeTest.test(
  "assignment limits count every launched reader but exclude the simulated example",
  () => {
    const study = create(sample, true);
    NodeAssert.equal(assignments(study), 0);
    const two = { routes: [{}, {}] };
    for (const limit of [-1, 0.5, "3", false, 10001])
      NodeAssert.throws(() => setLimit(study, limit));
    setLimit(study, 1);
    NodeAssert.throws(() => checkLimit(study, two));
    setLimit(study, 2);
    checkLimit(study, two);
    study.runs.push({ ...two, status: "failed" });
    NodeAssert.equal(assignments(study), 2);
    NodeAssert.throws(() => checkLimit(study, { routes: [{}] }));
    setLimit(study, null);
    checkLimit(study, two);
  },
);
