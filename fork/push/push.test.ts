// Run: node --test fork/push/push.test.ts
// The program with the owner's Apple key: what it takes, what it makes of it, what it refuses, and what its user may do.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  APPLE,
  bearer,
  keyFolder,
  LIMITS,
  parse,
  payload,
  RATES,
  readKey,
  Sender,
  serve,
  TOPIC,
  type Request,
} from "./sender.ts";
import { DISPLAY_NAME, IOS_BUNDLE_ID } from "../ids.ts";

const HERE = import.meta.dirname;
const TOKEN = "ab".repeat(32);
const DONE = {
  kind: "done",
  token: TOKEN,
  host: "production",
  environment: "env",
  thread: "thread",
  title: "Fix the build",
} as const;
const ROW = {
  phase: "running",
  environment: "env",
  thread: "thread",
  title: "Fix the build",
} as const;
const ACTIVITY = {
  kind: "activity",
  token: TOKEN,
  host: "production",
  count: 1,
  rows: [ROW],
} as const;
const made = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const KEY = { teamId: "TESTTEAM00", keyId: "TESTKEY000", privateKey: made.privateKey };
const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "invpush-"));
const closing: Array<() => void> = [];
NodeTest.after(() => {
  for (const close of closing.reverse()) close();
  NodeFS.rmSync(temporary, { recursive: true });
});

/** Apple's half, on this machine. */
async function apple(
  answer: (n: number) => { status: number; reason?: string } | null = () => ({ status: 200 }),
) {
  const asked: Array<{ headers: NodeHttp2.IncomingHttpHeaders; body: string }> = [];
  const server = NodeHttp2.createServer();
  let connections = 0;
  server.on("session", () => (connections += 1));
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.on("error", () => {});
    stream.on("data", (chunk) => (body += String(chunk)));
    stream.on("end", () => {
      const said = answer(asked.push({ headers, body }));
      if (said === null) return;
      stream.respond({ ":status": said.status });
      stream.end(said.reason ? JSON.stringify({ reason: said.reason }) : "");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  closing.push(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  return { asked, hosts: { production: url, sandbox: url }, connections: () => connections };
}
function sending(options: {
  hosts: Record<"production" | "sandbox", string>;
  key?: () => typeof KEY;
  answerMs?: number;
}) {
  const log: string[] = [];
  let now = Date.parse("2026-12-01T12:00:00Z");
  const sender = new Sender({
    key: () => KEY,
    ...options,
    now: () => now,
    log: (line) => void log.push(line),
  });
  closing.push(() => sender.close());
  return { sender, log, later: (ms: number) => (now += ms) };
}
const token = (n: number) => NodeCrypto.createHash("sha256").update(String(n)).digest("hex");

NodeTest.test("the one app's topic, and Apple's two hosts, whatever is asked", () => {
  NodeAssert.equal(TOPIC, IOS_BUNDLE_ID);
  NodeAssert.deepEqual(APPLE, {
    production: "https://api.push.apple.com",
    sandbox: "https://api.sandbox.push.apple.com",
  });
  const text = NodeFS.readFileSync(NodePath.join(HERE, "sender.ts"), "utf8");
  // Nothing of it can be pointed elsewhere, and it runs nothing.
  NodeAssert.deepEqual([...text.matchAll(/process\.env\.(\w+)/g)].map(([, name]) => name).sort(), [
    "LISTEN_FDS",
    "LISTEN_PID",
  ]);
  NodeAssert.deepEqual([...text.matchAll(/from "([^"]+)"/g)].map(([, name]) => name).sort(), [
    "node:crypto",
    "node:fs",
    "node:http2",
    "node:net",
    "node:path",
  ]);
  NodeAssert.doesNotMatch(text, /child_process|process\.argv|import\(|fetch\(|eval|new Function/);
});

NodeTest.test("takes a notification of each kind and an activity, as they are", () => {
  for (const kind of ["approval", "input", "done", "failed"] as const)
    NodeAssert.deepEqual(parse(JSON.stringify({ ...DONE, kind })), { ...DONE, kind });
  const { title: _title, ...untitled } = DONE;
  NodeAssert.deepEqual(parse(JSON.stringify({ ...untitled, collapse: "a-b_c.1" })), {
    ...untitled,
    collapse: "a-b_c.1",
  });
  NodeAssert.deepEqual(parse(JSON.stringify(ACTIVITY)), ACTIVITY);
  NodeAssert.deepEqual(parse(JSON.stringify({ ...ACTIVITY, count: 0, rows: [] })), {
    ...ACTIVITY,
    count: 0,
    rows: [],
  });
  NodeAssert.deepEqual(parse(JSON.stringify({ ...DONE, token: TOKEN.toUpperCase() })), DONE);
});

const REFUSED: ReadonlyArray<readonly [string, unknown]> = [
  ["not an object", []],
  ["a field it doesn't take", { ...DONE, payload: { aps: {} } }],
  ["a field it doesn't take", { ...DONE, topic: "com.example.other" }],
  ["a field it doesn't take", { ...DONE, body: "words" }],
  ["a field it doesn't take", { ...DONE, count: 1 }],
  ["a field it doesn't take", { ...ACTIVITY, title: "x" }],
  ["a field it doesn't take", { ...ACTIVITY, rows: [{ ...ROW, projectTitle: "x" }] }],
  ["a field it doesn't take", JSON.parse(`{"__proto__":{},${JSON.stringify(DONE).slice(1)}`)],
  ["token", { ...DONE, token: "../../3/device/x" }],
  ["token", { ...DONE, token: "ab".repeat(31) }],
  ["token", { ...DONE, token: "ab".repeat(257) }],
  ["token", { ...DONE, token: [TOKEN] }],
  ["host", { ...DONE, host: "https://example.test" }],
  ["host", { ...DONE, host: ["production"] }],
  ["host", { ...DONE, host: "toString" }],
  ["kind", { ...DONE, kind: "background" }],
  ["kind", { ...DONE, kind: ["done"] }],
  ["environment", { ...DONE, environment: "e nv" }],
  ["thread", { ...DONE, thread: "x".repeat(LIMITS.id + 1) }],
  ["thread", { ...DONE, thread: "thréad" }],
  ["title", { ...DONE, title: "x".repeat(LIMITS.title + 1) }],
  ["title", { ...DONE, title: "two\nlines" }],
  ["title", { ...DONE, title: "turned \u202e round" }],
  ["title", { ...DONE, title: "half \ud800" }],
  ["title", { ...DONE, title: " " }],
  ["title", { ...DONE, title: 1 }],
  ["collapse", { ...DONE, collapse: "x".repeat(65) }],
  ["collapse", { ...DONE, collapse: "a\r\nb" }],
  ["count", { ...ACTIVITY, count: 100 }],
  ["count", { ...ACTIVITY, count: -1 }],
  ["count", { ...ACTIVITY, count: 1.5 }],
  ["rows", { ...ACTIVITY, rows: Array.from({ length: LIMITS.rows + 1 }, () => ROW) }],
  ["rows", { ...ACTIVITY, rows: "x" }],
  ["phase", { ...ACTIVITY, rows: [{ ...ROW, phase: "other" }] }],
];
NodeTest.test("refuses everything else, and says which part", () => {
  for (const [why, value] of REFUSED)
    NodeAssert.equal(parse(JSON.stringify(value)), why, JSON.stringify(value).slice(0, 120));
  NodeAssert.equal(parse("{"), "not JSON");
  NodeAssert.equal(parse("null"), "not an object");
  // What it refuses can't be seen, so its own source holds none of it: NOT_WORDS is written in escapes.
  const source = NodeFS.readFileSync(new URL("./sender.ts", import.meta.url), "utf8");
  NodeAssert.doesNotMatch(source, /\p{Cf}/u);
});

NodeTest.test("the words are its own; the title is the thread's, or there is none", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  NodeAssert.deepEqual(payload(DONE, now), {
    aps: {
      alert: { title: "Fix the build", body: "Finished" },
      sound: "default",
      "thread-id": "env/thread",
    },
    body: { environmentId: "env", threadId: "thread", deepLink: "/threads/env/thread" },
  });
  const { title: _title, ...untitled } = DONE;
  const bodies = (["approval", "input", "done", "failed"] as const).map(
    (kind) => (payload({ ...untitled, kind }, now) as { aps: { alert: object } }).aps.alert,
  );
  NodeAssert.deepEqual(
    bodies,
    ["needs your approval", "asks you something", "finished", "failed"].map((what) => ({
      title: DISPLAY_NAME,
      body: `An agent ${what}`,
    })),
  );
  NodeAssert.match(
    JSON.stringify(payload({ ...DONE, thread: "a/../b?c#d" }, now)),
    /"deepLink":"\/threads\/env\/a%2F..%2Fb%3Fc%23d"/,
  );
  const { rows: _rows, ...activity } = ACTIVITY;
  const state = (request: Request) =>
    JSON.parse(
      (payload(request, now) as { aps: { "content-state": { props: string } } }).aps[
        "content-state"
      ].props,
    );
  // A name shown as a title, the app's as it is shown (FORK.md 10), on the lock screen as on an alert.
  NodeAssert.equal(state(ACTIVITY).title, DISPLAY_NAME);
  NodeAssert.deepEqual(state(ACTIVITY).activities, [
    {
      environmentId: "env",
      threadId: "thread",
      projectTitle: "",
      threadTitle: "Fix the build",
      modelTitle: "",
      phase: "running",
      status: "Working",
      updatedAt: "2026-12-01T12:00:00.000Z",
      deepLink: "/threads/env/thread",
    },
  ]);
  NodeAssert.equal(
    state({ ...activity, rows: [{ phase: "running", environment: "env", thread: "thread" }] })
      .activities[0].threadTitle,
    "Agent",
  );
  NodeAssert.deepEqual(payload({ ...activity, count: 0, rows: [] }, now), {
    aps: { timestamp: now / 1000, event: "end", "dismissal-date": now / 1000 + 15 },
  });
});

NodeTest.test("signs as Apple wants it, once in 50 minutes, and names the topic", async () => {
  const { asked, hosts } = await apple();
  const { sender, log, later } = sending({ hosts });
  NodeAssert.deepEqual(await sender.send({ ...DONE, collapse: "thread-1" }), { ok: true });
  NodeAssert.deepEqual(await sender.send(ACTIVITY), { ok: true });
  later(51 * 60_000);
  NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
  const [alert, activity, next] = asked.map(({ headers }) => headers);
  NodeAssert.equal(alert![":path"], `/3/device/${TOKEN}`);
  NodeAssert.deepEqual(
    [
      alert!["apns-topic"],
      alert!["apns-push-type"],
      alert!["apns-priority"],
      alert!["apns-collapse-id"],
    ],
    [TOPIC, "alert", "10", "thread-1"],
  );
  NodeAssert.deepEqual(
    [
      activity!["apns-topic"],
      activity!["apns-push-type"],
      activity!["apns-priority"],
      activity!["apns-collapse-id"],
    ],
    [`${TOPIC}.push-type.liveactivity`, "liveactivity", "5", undefined],
  );
  NodeAssert.equal(alert!.authorization, activity!.authorization);
  NodeAssert.notEqual(alert!.authorization, next!.authorization);
  const [head, claims, signature] = String(next!.authorization).replace("bearer ", "").split(".");
  NodeAssert.deepEqual(JSON.parse(Buffer.from(head!, "base64url").toString()), {
    alg: "ES256",
    kid: "TESTKEY000",
  });
  NodeAssert.deepEqual(JSON.parse(Buffer.from(claims!, "base64url").toString()), {
    iss: "TESTTEAM00",
    iat: Date.parse("2026-12-01T12:51:00Z") / 1000,
  });
  NodeAssert.ok(
    NodeCrypto.verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      { key: made.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature!, "base64url"),
    ),
  );
  NodeAssert.equal(bearer(KEY, 1).split(".").length, 3);
  // Its log has neither a token, a title, an id nor the key's own.
  for (const word of [
    TOKEN,
    TOKEN.slice(0, 12),
    "Fix the build",
    "thread-1",
    "TESTTEAM00",
    String(next!.authorization),
  ])
    NodeAssert.ok(!log.join("\n").includes(word), word);
  NodeAssert.match(log[0]!, /^done to [\w-]{8}: sent$/);
});

NodeTest.test(
  "says when a phone is gone, when Apple refused, and when nothing answered",
  async () => {
    const { hosts } = await apple(
      (n) =>
        [
          { status: 410, reason: "Unregistered" },
          { status: 400, reason: "BadDeviceToken" },
          { status: 503 },
          { status: 429, reason: "<b>" },
        ][n - 1] ?? null,
    );
    const { sender } = sending({ hosts });
    NodeAssert.deepEqual(await sender.send(DONE), {
      ok: false,
      gone: true,
      why: "410 Unregistered",
    });
    NodeAssert.deepEqual(await sender.send(DONE), {
      ok: false,
      gone: true,
      why: "400 BadDeviceToken",
    });
    NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "503" });
    NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "429" });
    const nobody = sending({
      hosts: { production: "http://127.0.0.1:9", sandbox: "http://127.0.0.1:9" },
    });
    NodeAssert.deepEqual(await nobody.sender.send(DONE), {
      ok: false,
      gone: false,
      why: "the connection failed",
    });
  },
);

NodeTest.test(
  "a connection that has gone quiet is not used again",
  { timeout: 10_000 },
  async () => {
    const { hosts, connections } = await apple((n) => (n === 1 ? null : { status: 200 }));
    // The limit times each message whole, a new connection's opening included, and the first is never answered whatever
    // it is: 50 ms timed out answered ones too on a loaded machine (2 of ~16 full runs, 5 Dec).
    const { sender } = sending({ hosts, answerMs: 2_000 });
    NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "timed out" });
    NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
    NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
    NodeAssert.equal(connections(), 2);
  },
);

NodeTest.test("a key Apple refuses is not signed with again for a minute", async () => {
  const { asked, hosts } = await apple((n) =>
    n === 1 ? { status: 403, reason: "InvalidProviderToken" } : { status: 200 },
  );
  let read = 0;
  const { sender, later } = sending({ hosts, key: () => (read++, KEY) });
  NodeAssert.deepEqual(await sender.send(DONE), {
    ok: false,
    gone: false,
    why: "403 InvalidProviderToken",
  });
  NodeAssert.deepEqual(await sender.send(DONE), {
    ok: false,
    gone: false,
    why: "Apple refused the key",
  });
  later(61_000);
  NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
  NodeAssert.deepEqual([asked.length, read], [2, 2]);
});

NodeTest.test(
  "so many to a phone, then one every so often; activities are counted apart",
  async () => {
    const { hosts } = await apple();
    const { sender, later } = sending({ hosts });
    const outcomes: boolean[] = [];
    for (let n = 0; n < RATES.alert[0] + 3; n += 1) outcomes.push((await sender.send(DONE)).ok);
    NodeAssert.equal(outcomes.filter(Boolean).length, RATES.alert[0]);
    NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "too many" });
    NodeAssert.deepEqual(await sender.send(ACTIVITY), { ok: true });
    later(RATES.alert[1]);
    NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
    NodeAssert.equal((await sender.send(DONE)).ok, false);
  },
);

NodeTest.test("so many in all, whoever to", async () => {
  const { asked, hosts } = await apple();
  const { sender, later } = sending({ hosts });
  // Phones Apple took one for.
  for (let n = 0; n < RATES.strangers[0]; n += 1)
    NodeAssert.equal((await sender.send({ ...DONE, token: token(n) })).ok, true);
  later(3_600_000);
  let sent = 0;
  for (let round = 0; round < 3; round += 1)
    for (let n = 0; n < RATES.strangers[0]; n += 1)
      if ((await sender.send({ ...DONE, token: token(n) })).ok) sent += 1;
  NodeAssert.equal(sent, RATES.all[0]);
  NodeAssert.equal(asked.length, RATES.strangers[0] + RATES.all[0]);
});

NodeTest.test("tokens nobody's phone has are not tried one after another", async () => {
  const { asked, hosts } = await apple(() => ({ status: 400, reason: "BadDeviceToken" }));
  const { sender, later } = sending({ hosts });
  for (let n = 0; n < 200; n += 1) {
    await sender.send({ ...DONE, token: token(n) });
    later(1_000);
  }
  NodeAssert.equal(asked.length, RATES.strangers[0] + Math.floor(200_000 / RATES.strangers[1]));
  // Nor do they push out what is remembered of a phone's own count.
  NodeAssert.ok(asked.length < 256);
});

NodeTest.test("a phone Apple lost is a stranger again", async () => {
  const { hosts } = await apple((n) =>
    n === 1 ? { status: 200 } : { status: 410, reason: "Unregistered" },
  );
  const { sender, later } = sending({ hosts });
  NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
  NodeAssert.equal((await sender.send(DONE)).ok, false);
  for (let n = 0; n < RATES.strangers[0] - 1; n += 1) {
    await sender.send({ ...DONE, token: token(n) });
    later(1_000);
  }
  NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "too many" });
});

NodeTest.test("what a thousand phones would take is bounded", async () => {
  const { hosts } = await apple();
  const { sender, later } = sending({ hosts });
  for (let n = 0; n < 1_000; n += 1) {
    await sender.send({ ...DONE, token: token(n) });
    // Slowly enough at the end that each is one Apple takes.
    later(n < 600 ? 100 : 60_000);
  }
  const { phones, known } = (
    sender as unknown as { rates: { phones: Map<string, unknown>; known: Set<string> } }
  ).rates;
  NodeAssert.ok(phones.size <= 256, `${phones.size} phones`);
  NodeAssert.ok(known.size > 20 && known.size <= 256, `${known.size} known`);
});

NodeTest.test("at most eight at once", async () => {
  const { hosts } = await apple(() => null);
  const { sender } = sending({ hosts });
  const waiting = Array.from({ length: 8 }, (_, n) => sender.send({ ...DONE, token: token(n) }));
  NodeAssert.deepEqual(await sender.send({ ...DONE, token: token(9) }), {
    ok: false,
    gone: false,
    why: "busy",
  });
  sender.close();
  NodeAssert.deepEqual(
    new Set((await Promise.all(waiting)).map((outcome) => outcome.ok)),
    new Set([false]),
  );
});

NodeTest.test(
  "an activity fits Apple's 4 KB whatever the titles, its last rows going first",
  async () => {
    const { asked, hosts } = await apple();
    const { sender } = sending({ hosts });
    const row = {
      ...ROW,
      title: "ﷺ".repeat(LIMITS.title),
      thread: "%".repeat(LIMITS.id),
      environment: "%".repeat(LIMITS.id),
    };
    NodeAssert.deepEqual(
      await sender.send({ ...ACTIVITY, count: 5, rows: Array.from({ length: 5 }, () => row) }),
      { ok: true },
    );
    NodeAssert.ok(Buffer.byteLength(asked[0]!.body) <= LIMITS.payload);
    NodeAssert.deepEqual(
      await sender.send({
        ...DONE,
        title: row.title,
        thread: row.thread,
        environment: row.environment,
      }),
      { ok: true },
    );
  },
);

NodeTest.test(
  "the key is root's file, for its own group at most, and nothing else is taken for one",
  () => {
    const owner = process.getuid!();
    const folder = (
      name: string,
      files: { config?: string; pem?: string; mode?: number; link?: boolean },
    ) => {
      const at = NodePath.join(temporary, name);
      NodeFS.mkdirSync(at);
      NodeFS.writeFileSync(
        NodePath.join(at, "config.json"),
        files.config ?? JSON.stringify({ teamId: KEY.teamId, keyId: KEY.keyId }),
        { mode: 0o640 },
      );
      const file = NodePath.join(at, "AuthKey.p8");
      NodeFS.writeFileSync(
        files.link ? `${file}.real` : file,
        files.pem ?? String(made.privateKey.export({ type: "pkcs8", format: "pem" })),
        { mode: 0o640 },
      );
      if (files.link) NodeFS.symlinkSync(`${file}.real`, file);
      else NodeFS.chmodSync(file, files.mode ?? 0o640);
      return at;
    };
    NodeAssert.equal(readKey(folder("good", {}), owner).keyId, KEY.keyId);
    NodeAssert.throws(
      () => readKey(folder("readable", { mode: 0o644 }), owner),
      /root's, 0640 at most/,
    );
    NodeAssert.throws(
      () => readKey(folder("group-writes", { mode: 0o660 }), owner),
      /root's, 0640 at most/,
    );
    NodeAssert.throws(() => readKey(folder("others", {}), owner + 1), /root's, 0640 at most/);
    NodeAssert.throws(() => readKey(folder("link", { link: true }), owner), /ELOOP/);
    NodeAssert.throws(() => readKey(NodePath.join(temporary, "none"), owner), /ENOENT/);
    NodeAssert.throws(
      () => readKey(folder("short", { config: '{"teamId":"x","keyId":"y"}' }), owner),
      /teamId and keyId/,
    );
    for (const [name, pem] of [
      ["words", "not a key"],
      [
        "rsa",
        String(
          NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
            type: "pkcs8",
            format: "pem",
          }),
        ),
      ],
    ] as const)
      NodeAssert.throws(
        () => readKey(folder(name, { pem }), owner),
        (error: Error) =>
          /no (?:private|P-256) key/.test(error.message) &&
          !error.message.includes(pem.slice(0, 20)),
      );
  },
);

NodeTest.test("without a key it sends nothing, and reads it when it is there", async () => {
  const { asked, hosts } = await apple();
  let there = false;
  const { sender, log } = sending({
    hosts,
    key: () => {
      if (!there) throw new Error("/etc/x is not there");
      return KEY;
    },
  });
  NodeAssert.deepEqual(await sender.send(DONE), { ok: false, gone: false, why: "no key" });
  there = true;
  NodeAssert.deepEqual(await sender.send(DONE), { ok: true });
  NodeAssert.equal(asked.length, 1);
  NodeAssert.match(log[0]!, /^no key: /);
});

async function socket(sender: Pick<Sender, "send">, idleMs?: number) {
  const at = NodePath.join(temporary, `s${closing.length}.sock`);
  const server = serve(sender, { path: at }, idleMs);
  closing.push(() => server.close());
  await new Promise<void>((done) => server.once("listening", () => done()));
  return (write: (to: NodeNet.Socket) => void) =>
    new Promise<string>((done) => {
      let text = "";
      const to = NodeNet.connect(at, () => write(to));
      to.setEncoding("utf8");
      to.on("data", (chunk) => (text += chunk));
      to.on("error", () => {});
      to.on("close", () => done(text));
    });
}
NodeTest.test("the socket: one short line in, one line out, and the connection ends", async () => {
  const taken: Request[] = [];
  const ask = await socket({ send: async (request) => (taken.push(request), { ok: true }) });
  NodeAssert.equal(await ask((to) => to.write(`${JSON.stringify(DONE)}\n`)), '{"ok":true}\n');
  // In pieces, as it may come.
  NodeAssert.equal(
    await ask((to) => {
      const text = `${JSON.stringify(DONE)}\n`;
      to.write(text.slice(0, 20));
      setTimeout(() => to.write(text.slice(20)), 20);
    }),
    '{"ok":true}\n',
  );
  NodeAssert.deepEqual(taken, [DONE, DONE]);
  NodeAssert.match(
    await ask((to) => to.write("{}\n")),
    /^\{"ok":false,"gone":false,"why":"refused: token"\}\n$/,
  );
  NodeAssert.match(
    await ask((to) => to.write(`${JSON.stringify(DONE)}\n${JSON.stringify(DONE)}\n`)),
    /refused: not one short line/,
  );
  NodeAssert.match(
    await ask((to) => to.write("x".repeat(LIMITS.line + 1))),
    /refused: not one short line/,
  );
  NodeAssert.equal(await ask((to) => to.end()), "");
  NodeAssert.equal(taken.length, 2);
  // And it still answers.
  NodeAssert.equal(await ask((to) => to.write(`${JSON.stringify(DONE)}\n`)), '{"ok":true}\n');
});
NodeTest.test("the socket: one that says nothing is let go of", { timeout: 10_000 }, async () => {
  const ask = await socket({ send: async () => ({ ok: true }) }, 50);
  NodeAssert.equal(await ask(() => {}), "");
  NodeAssert.equal(await ask((to) => to.write('{"kind":')), "");
});

const read = (name: string) => NodeFS.readFileSync(NodePath.join(HERE, name), "utf8");
const says = (text: string, line: string) => NodeAssert.ok(text.split("\n").includes(line), line);
NodeTest.test("a zone's sender reads its own zone's key, never the old fork's", () => {
  NodeAssert.doesNotMatch(read("sender.ts"), /\/etc\/invincible-push/);
  // Where setup.sh puts it, as is: the folder is worked out from there, never from an argument or a variable.
  says(read("setup.sh"), 'install -o root -g root -m 644 sender.ts check.ts "$ZONE_BASE/push/"');
  NodeAssert.equal(keyFolder("/opt/invz-inv2a/push"), "/etc/invz-inv2a-push");
  for (const place of [
    HERE,
    "/opt/invincible-app/push",
    "/opt/invz-inv2a/push/x",
    "/opt/invz-Inv2a/push",
    "/opt/invz-a/push",
    "/opt/invz-a/b/push",
    "/opt/invz-inv2a/push/../../invz-other/push",
  ])
    NodeAssert.equal(keyFolder(place), null, place);
});
NodeTest.test("the unit: its own user, nothing it can write, and never without its rule", () => {
  const unit = read("invz-push.service");
  for (const line of [
    "User=invz-@ZONE@-push",
    "Group=invz-@ZONE@-push",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectProc=invisible",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
    "IPAddressDeny=any",
    "Restart=no",
    "ExecStartPre=+/usr/sbin/nft list table inet invz_@ZONE@_push",
    "ExecStart=/opt/invz-@ZONE@/node/bin/node /opt/invz-@ZONE@/push/sender.ts",
  ])
    says(unit, line);
  NodeAssert.doesNotMatch(
    unit,
    /^(?:ReadWritePaths|StateDirectory|RuntimeDirectory|AmbientCapabilities|SupplementaryGroups|Environment(?:File)?)=/m,
  );
  const socket = read("invz-push.socket");
  for (const line of [
    "ListenStream=/run/invz-@ZONE@-push.sock",
    "SocketUser=root",
    "SocketGroup=invz-@ZONE@",
    "SocketMode=0660",
    "ConditionPathExists=/etc/invz-@ZONE@-push/AuthKey.p8",
  ])
    says(socket, line);
});
NodeTest.test(
  "its rule loads through the guard, which takes it for a user of its own alone",
  () => {
    const egress = read("invz-push-egress.service");
    NodeAssert.doesNotMatch(egress, /nft (-f|--file)/);
    says(egress, "ExecStart=/usr/local/sbin/invz-nft-load /etc/invz-@ZONE@-push/egress.nft");
    const setup = read("setup.sh");
    const checked = setup.indexOf('/usr/local/sbin/invz-nft-load --validate "$ETC/.egress.nft"');
    NodeAssert.ok(
      checked >= 0 && setup.indexOf('mv "$ETC/.egress.nft" "$ETC/egress.nft"') > checked,
    );
    NodeAssert.doesNotMatch(setup, /useradd [^\n]*--system/);
    // The guard itself, on the rule as setup.sh fills it in: a user of uid 1000 and up is taken, a system account refused.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-push-guard-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(dir, "egress.nft"),
        read("invz-push-egress.nft").replaceAll("@ZONE@", "t1"),
      );
      const guard = (uid: number) => {
        NodeFS.writeFileSync(
          NodePath.join(dir, "id"),
          `#!/bin/sh\n[ "$1 $2 $3" = "-u -- invz-t1-push" ] && echo ${uid} || exit 1\n`,
          { mode: 0o755 },
        );
        return NodeChildProcess.spawnSync(
          "bash",
          [
            NodePath.join(HERE, "../ultra/nft-load.sh"),
            "--validate",
            NodePath.join(dir, "egress.nft"),
          ],
          { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } },
        );
      };
      NodeAssert.equal(guard(1011).status, 0);
      const system = guard(998);
      NodeAssert.equal(system.status, 1);
      NodeAssert.match(system.stderr, /skuid invz-t1-push is id 998: root or a system account/);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);

NodeTest.test("where the rule's table is gone, systemd's own wall holds its addresses", () => {
  const allowed = /^IPAddressAllow=(.*)$/m.exec(read("invz-push.service"))?.[1]?.split(" ");
  const rule = [
    ...read("invz-push-egress.nft").matchAll(/^\s*ip6? daddr (\S+) tcp dport 443 accept$/gm),
  ].map(([, range]) => range);
  NodeAssert.deepEqual(allowed, ["localhost", ...rule]);
});

NodeTest.test(
  "the rule: Apple's addresses on 443 and the machine's own resolver, by its user, and nothing else",
  () => {
    const rule = read("invz-push-egress.nft");
    const lines = rule
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    NodeAssert.deepEqual(lines, [
      "table inet invz_@ZONE@_push",
      "delete table inet invz_@ZONE@_push",
      "table inet invz_@ZONE@_push {",
      "chain out {",
      "type filter hook output priority 0; policy accept;",
      // Never "whoever isn't": a packet without a user (the kernel's) matches neither.
      'meta skuid "invz-@ZONE@-push" goto sender',
      "}",
      "chain sender {",
      'ip daddr 127.0.0.53 oifname "lo" meta l4proto { tcp, udp } th dport 53 accept',
      "ip daddr 17.0.0.0/8 tcp dport 443 accept",
      "ip6 daddr 2620:149::/32 tcp dport 443 accept",
      "reject",
      "}",
      "}",
    ]);
  },
);
NodeTest.test(
  "what root sets up: files of its own, no home, no login, nothing of anybody else's run",
  () => {
    const setup = read("setup.sh");
    NodeAssert.match(
      setup,
      /useradd --no-create-home --home-dir \/nonexistent --shell \/usr\/sbin\/nologin .*"\$PUSH"/,
    );
    // A user of uid 1000 and up, as the guard its rule loads through holds (no system account: that is root's kind).
    NodeAssert.match(setup, /\[ "\$\(id -u "\$PUSH"\)" -ge 1000 \] \|\|/);
    NodeAssert.match(setup, /install -d -o root -g "\$PUSH" -m 750 "\$ETC"/);
    NodeAssert.match(setup, /^\. \.\.\/ultra\/zone\.sh$/m);
    NodeAssert.doesNotMatch(setup, /\/opt\/invincible-app|invincible-push|\binvapp\b/);
    NodeAssert.doesNotMatch(setup, /\/home\/|runuser|sudo|curl|npm|usermod -a|gpasswd/);
  },
);

// The badge (lead, 2 Dec): one field and one kind more. The forms before it are taken as they were.
const BADGE = {
  kind: "badge",
  token: TOKEN,
  host: "production",
  environment: "env",
  badge: 3,
} as const;

NodeTest.test(
  "the form before the badge is taken and sent as it was: no number on the icon",
  () => {
    NodeAssert.deepEqual(parse(JSON.stringify(DONE)), DONE);
    const said = payload(DONE as Request, Date.parse("2026-12-02T07:00:00Z")) as {
      aps: Record<string, unknown>;
    };
    NodeAssert.equal("badge" in said.aps, false);
  },
);

NodeTest.test(
  "an alert may carry the icon's number, and the badge alone is that number, with nothing to read",
  () => {
    NodeAssert.deepEqual(parse(JSON.stringify({ ...DONE, badge: 2 })), { ...DONE, badge: 2 });
    const alert = payload({ ...DONE, badge: 2 } as Request, 0) as { aps: Record<string, unknown> };
    NodeAssert.equal(alert.aps.badge, 2);
    NodeAssert.equal(typeof alert.aps.alert, "object");
    NodeAssert.deepEqual(parse(JSON.stringify(BADGE)), BADGE);
    NodeAssert.deepEqual(payload(BADGE, 0), {
      aps: { badge: 3 },
      body: { kind: "badge", environmentId: "env" },
    });
    NodeAssert.deepEqual(parse(JSON.stringify({ ...BADGE, badge: 0 })), { ...BADGE, badge: 0 });
  },
);

NodeTest.test("refuses a number the icon can't show, and a badge where it has no place", () => {
  for (const badge of [-1, 1.5, LIMITS.badge + 1, "3", null])
    NodeAssert.equal(parse(JSON.stringify({ ...BADGE, badge })), "badge", String(badge));
  NodeAssert.equal(parse(JSON.stringify({ ...DONE, badge: -2 })), "badge");
  NodeAssert.equal(
    parse(JSON.stringify({ ...BADGE, thread: "thread" })),
    "a field it doesn't take",
  );
  NodeAssert.equal(parse(JSON.stringify({ ...BADGE, title: "words" })), "a field it doesn't take");
  NodeAssert.equal(parse(JSON.stringify({ ...ACTIVITY, badge: 1 })), "a field it doesn't take");
  NodeAssert.equal(
    parse(JSON.stringify({ kind: "takes", token: TOKEN })),
    "a field it doesn't take",
  );
});

NodeTest.test(
  "the badge alone goes as a quiet alert, with no thread and nothing to collapse",
  async () => {
    const { asked, hosts } = await apple();
    const { sender } = sending({ hosts });
    NodeAssert.deepEqual(await sender.send(BADGE), { ok: true });
    const [{ headers, body }] = asked as [(typeof asked)[number]];
    NodeAssert.deepEqual(
      [
        headers["apns-topic"],
        headers["apns-push-type"],
        headers["apns-priority"],
        headers["apns-collapse-id"],
      ],
      [TOPIC, "alert", "5", undefined],
    );
    NodeAssert.deepEqual(JSON.parse(body), {
      aps: { badge: 3 },
      body: { kind: "badge", environmentId: "env" },
    });
  },
);

NodeTest.test("says what it takes when a server asks, and sends nothing for that", async () => {
  const taken: Request[] = [];
  const ask = await socket({ send: async (request) => (taken.push(request), { ok: true }) });
  NodeAssert.equal(
    await ask((to) => to.write('{"kind":"takes"}\n')),
    '{"ok":true,"takes":{"badge":true,"question":true,"report":true}}\n',
  );
  NodeAssert.deepEqual(taken, []);
});

// A workflow's question (item 7): a person answers it on its run, so the run is where a thread would be.
const QUESTION = {
  kind: "question",
  token: TOKEN,
  host: "production",
  environment: "env",
  run: "2421476cbdeb84a8c0a2562e1be9f643",
  title: "Ready for you to merge",
} as const;

NodeTest.test("takes a workflow's question, with its run and no thread", () => {
  NodeAssert.deepEqual(parse(JSON.stringify(QUESTION)), QUESTION);
  const { title: _title, ...untitled } = QUESTION;
  const more = { ...untitled, collapse: "a-b_c.1", badge: 2 };
  NodeAssert.deepEqual(parse(JSON.stringify(more)), more);
  const { run: _run, ...runless } = untitled;
  for (const [why, value] of [
    ["run", runless],
    ["run", { ...untitled, run: "r un" }],
    ["run", { ...untitled, run: "x".repeat(LIMITS.id + 1) }],
    ["run", { ...untitled, run: 7 }],
    ["environment", { ...untitled, environment: "e nv" }],
    ["title", { ...QUESTION, title: "two\nlines" }],
    ["collapse", { ...untitled, collapse: "a\r\nb" }],
    ["badge", { ...untitled, badge: -1 }],
    ["a field it doesn't take", { ...QUESTION, thread: "thread" }],
    ["a field it doesn't take", { ...DONE, run: "run" }],
    ["a field it doesn't take", { ...ACTIVITY, run: "run" }],
    ["a field it doesn't take", { ...BADGE, run: "run" }],
  ] as const)
    NodeAssert.equal(parse(JSON.stringify(value)), why, JSON.stringify(value).slice(0, 120));
});

NodeTest.test("a question's words are its own, and it opens its run", () => {
  NodeAssert.deepEqual(payload(QUESTION, 0), {
    aps: {
      alert: { title: "Ready for you to merge", body: "Asks you something" },
      sound: "default",
      "thread-id": "env/workflows/2421476cbdeb84a8c0a2562e1be9f643",
    },
    body: {
      environmentId: "env",
      runId: "2421476cbdeb84a8c0a2562e1be9f643",
      deepLink: "/workflows/env/2421476cbdeb84a8c0a2562e1be9f643",
    },
  });
  const { title: _title, ...untitled } = QUESTION;
  NodeAssert.deepEqual((payload(untitled, 0) as { aps: { alert: object } }).aps.alert, {
    title: DISPLAY_NAME,
    body: "A workflow asks you something",
  });
  NodeAssert.equal(
    (payload({ ...untitled, badge: 4 }, 0) as { aps: { badge: number } }).aps.badge,
    4,
  );
  NodeAssert.match(
    JSON.stringify(payload({ ...untitled, run: "a/../b?c#d" }, 0)),
    /"deepLink":"\/workflows\/env\/a%2F..%2Fb%3Fc%23d"/,
  );
});

// A bot's report (BOTS.md, "The morning brief"): it answered in its room's thread, which the push opens.
const REPORT = {
  kind: "report",
  token: TOKEN,
  host: "production",
  environment: "env",
  thread: "room-thread",
  bot: "brief",
  line: "2 pull requests wait on your review",
} as const;

NodeTest.test(
  "takes a bot's report, with its room's thread, its name, and its first line or none",
  () => {
    NodeAssert.deepEqual(parse(JSON.stringify(REPORT)), REPORT);
    const { line: _line, ...lineless } = REPORT;
    const more = { ...lineless, collapse: "brief.1", badge: 1 };
    NodeAssert.deepEqual(parse(JSON.stringify(more)), more);
    for (const [why, value] of [
      ["bot", { ...lineless, bot: "Brief" }],
      ["bot", { ...lineless, bot: "brief bot" }],
      ["bot", { ...lineless, bot: "b".repeat(33) }],
      ["bot", { ...lineless, bot: 7 }],
      ["thread", { ...lineless, thread: "t hread" }],
      ["line", { ...REPORT, line: "two\nlines" }],
      ["line", { ...REPORT, line: "x".repeat(LIMITS.title + 1) }],
      ["line", { ...REPORT, line: " " }],
      ["a field it doesn't take", { ...REPORT, title: "a title" }],
      ["a field it doesn't take", { ...REPORT, run: "run" }],
      ["a field it doesn't take", { ...QUESTION, bot: "brief" }],
      ["a field it doesn't take", { ...DONE, line: "a line" }],
    ] as const)
      NodeAssert.equal(parse(JSON.stringify(value)), why, JSON.stringify(value).slice(0, 120));
  },
);

NodeTest.test(
  "a report says which bot answered, its first line only where given, and opens the room",
  () => {
    NodeAssert.deepEqual(payload(REPORT, 0), {
      aps: {
        alert: { title: "@brief answered", body: "2 pull requests wait on your review" },
        sound: "default",
        "thread-id": "env/room-thread",
      },
      body: {
        kind: "report",
        environmentId: "env",
        threadId: "room-thread",
        deepLink: "/threads/env/room-thread",
      },
    });
    const { line: _line, ...lineless } = REPORT;
    NodeAssert.deepEqual((payload(lineless, 0) as { aps: { alert: object } }).aps.alert, {
      title: DISPLAY_NAME,
      body: "@brief answered",
    });
  },
);

NodeTest.test("a report goes to Apple as an alert, and its line never to the log", async () => {
  const { asked, hosts } = await apple();
  const { sender, log } = sending({ hosts });
  NodeAssert.deepEqual(await sender.send({ ...REPORT, collapse: "brief.1" }), { ok: true });
  const [{ headers, body }] = asked as [(typeof asked)[number]];
  NodeAssert.deepEqual(
    [headers["apns-push-type"], headers["apns-collapse-id"]],
    ["alert", "brief.1"],
  );
  NodeAssert.equal(JSON.parse(body).body.deepLink, "/threads/env/room-thread");
  NodeAssert.doesNotMatch(log.join("\n"), /review|room-thread|brief/);
});

NodeTest.test(
  "a question goes to Apple as an alert, taking the place of its run's last one",
  async () => {
    const { asked, hosts } = await apple();
    const { sender, log } = sending({ hosts });
    NodeAssert.deepEqual(await sender.send({ ...QUESTION, collapse: "run.1" }), { ok: true });
    const [{ headers, body }] = asked as [(typeof asked)[number]];
    NodeAssert.deepEqual(
      [
        headers["apns-topic"],
        headers["apns-push-type"],
        headers["apns-priority"],
        headers["apns-collapse-id"],
      ],
      [TOPIC, "alert", "10", "run.1"],
    );
    NodeAssert.equal(
      JSON.parse(body).body.deepLink,
      "/workflows/env/2421476cbdeb84a8c0a2562e1be9f643",
    );
    // Never its title or its run.
    NodeAssert.doesNotMatch(log.join("\n"), /Ready|2421476c/);
  },
);
