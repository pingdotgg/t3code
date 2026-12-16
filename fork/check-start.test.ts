// Run: node --test fork/check-start.test.ts
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { startsAndStaysUp } from "./check-start.mjs";

/** A build whose bin.mjs is `source`: it reads `--port` as the server's would. */
async function check(source: string) {
  const dist = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-start-dist-"));
  try {
    NodeFS.writeFileSync(
      NodePath.join(dist, "bin.mjs"),
      `import * as NodeHttp from "node:http";\nconst port = Number(process.argv[process.argv.indexOf("--port") + 1]);\n${source}`,
    );
    return await startsAndStaysUp(dist, { timeoutMs: 10_000, settleMs: 1_500 });
  } finally {
    NodeFS.rmSync(dist, { recursive: true, force: true });
  }
}

const serve = `NodeHttp.createServer((request, response) => response.end("{}")).listen(port, "127.0.0.1");`;

NodeTest.test("a server that dies as it loads doesn't pass, and says why", async () => {
  const { ok, said } = await check(
    `throw new TypeError("Cannot read properties of undefined (reading 'parametersSchema')");`,
  );
  NodeAssert.equal(ok, false);
  NodeAssert.match(said, /exited .* before it answered/);
  NodeAssert.match(said, /parametersSchema/);
});

NodeTest.test("a server that answers and stays up passes", async () => {
  NodeAssert.deepEqual(await check(serve), { ok: true, said: "" });
});

NodeTest.test("a server that answers, then exits, doesn't pass", async () => {
  const { ok, said } = await check(`${serve}\nsetTimeout(() => process.exit(3), 500);`);
  NodeAssert.equal(ok, false);
  NodeAssert.match(said, /exited|stopped answering/);
});

// Ultra's deploy job runs check-dist with a zone's variables in its environment; the check's server must not see them.
NodeTest.test(
  "the server it starts sees no INVAPP_* or T3CODE_* variable it was run with",
  async () => {
    const sentinel = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-start-zone-"));
    const saved = { invapp: process.env.INVAPP_HOME, t3code: process.env.T3CODE_HOME };
    process.env.INVAPP_HOME = sentinel;
    process.env.T3CODE_HOME = sentinel;
    try {
      const { ok } = await check(
        `import * as NodeFS from "node:fs";\nfor (const home of [process.env.INVAPP_HOME, process.env.T3CODE_HOME]) if (home) NodeFS.writeFileSync(home + "/written", "");\n${serve}`,
      );
      NodeAssert.equal(ok, true);
      NodeAssert.deepEqual(NodeFS.readdirSync(sentinel), []);
    } finally {
      for (const [name, value] of [
        ["INVAPP_HOME", saved.invapp],
        ["T3CODE_HOME", saved.t3code],
      ] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      NodeFS.rmSync(sentinel, { recursive: true, force: true });
    }
  },
);

// A server prints its pairing link, its token and a QR code; none of it may reach a log, passed or not.
const secrets = [
  'console.log("Pairing link: http://127.0.0.1:1/pair#token=test-not-real");',
  'console.log("Token: test-token-not-real");',
  'console.log("█▀▀▀▀▀█ ▄▀▄ █▀▀▀▀▀█\\n█ ███ █ ▀▄▀ █ ███ █");',
].join("\n");

NodeTest.test(
  "nothing the server prints reaches what it says, when it dies or when it passes",
  async () => {
    const died = await check(`${secrets}\nthrow new TypeError("boom at load");`);
    NodeAssert.equal(died.ok, false);
    NodeAssert.match(died.said, /exited \(1\) before it answered/);
    NodeAssert.match(died.said, /TypeError: boom at load/);
    const passed = await check(`${secrets}\n${serve}`);
    NodeAssert.deepEqual(passed, { ok: true, said: "" });
    for (const said of [died.said, passed.said])
      NodeAssert.doesNotMatch(said, /token|pair|test-not-real|[▀▄█]/i);
  },
);

// A built server answers its own routes as it serves them; one that isn't the zone's probe path still counts.
NodeTest.test("a server that answers / with any response under 500 passes", async () => {
  const { ok } = await check(
    `NodeHttp.createServer((request, response) => { response.statusCode = request.url === "/" ? 302 : 404; response.end(); }).listen(port, "127.0.0.1");`,
  );
  NodeAssert.equal(ok, true);
});

// A server's child that outlives it, still writing in its home, must not stop the check, which cleans up after both.
NodeTest.test(
  "a child still writing after the server stops leaves the check's verdict as it was",
  async () => {
    const child = `
    process.on("SIGTERM", () => {});
    const NodeFS = await import("node:fs");
    for (let n = 0; ; n++) { try { NodeFS.mkdirSync(process.env.HOME + "/d" + n, { recursive: true }); NodeFS.writeFileSync(process.env.HOME + "/d" + n + "/f", "x"); } catch {} }
  `;
    const { ok } = await check(
      `import * as NodeChildProcess from "node:child_process";\nNodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(child)}], { stdio: "ignore" });\nprocess.on("SIGTERM", () => process.exit(0));\n${serve}`,
    );
    NodeAssert.equal(ok, true);
  },
);
