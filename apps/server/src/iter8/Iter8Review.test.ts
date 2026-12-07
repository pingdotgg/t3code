// @effect-diagnostics nodeBuiltinImport:off - the fixtures use iter8's SQLite and loopback HTTP boundaries.
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type Iter8CreateNoteInput,
  type Iter8ReviewSnapshot,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Iter8Review from "./Iter8Review.ts";

const createdAt = "2026-01-10T12:00:00.000Z";
const projectRoot = "/workspace/checkout-flow";
const token = "fixture-page-token";
const unavailableSnapshot = { available: false, sessions: [], pages: [] };
const anchor = {
  selector: ["main", "button.confirm"],
  role: "button",
  name: "Confirm",
  box: { x: 12, y: 40, width: 105, height: 36 },
} as const;
const createInput = {
  pageId: "pg1",
  intent: "fix",
  body: "Align the confirmation button",
  anchor,
  url: "http://pg1.localhost:4173/confirm?step=2",
  viewport: { width: 1200, height: 720, devicePixelRatio: 2 },
  theme: "dark",
} satisfies Iter8CreateNoteInput;
const updateInput = { pageId: "pg1", noteId: "N2", intent: "keep", body: "" } as const;
const deleteInput = { pageId: "pg1", noteId: "N2" };
const sendInput = { pageId: "pg1", idempotencyKey: "checkout-request-01" };

const withStore = (file: string, write: (db: NodeSqlite.DatabaseSync) => void) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    write(db);
  } finally {
    db.close();
  }
};

const writeStore = (file: string, port = 4173, generation = 7, pageToken = token) =>
  withStore(file, (db) => {
    db.exec(`
      CREATE TABLE owners (id TEXT PRIMARY KEY, agent TEXT, label TEXT, cwd TEXT, busy INTEGER, gone_reason TEXT);
      CREATE TABLE pages (id TEXT PRIMARY KEY, token TEXT, project_root TEXT, port INTEGER, owner_id TEXT, generation INTEGER, created_at TEXT);
      CREATE TABLE rounds (id TEXT PRIMARY KEY, page_id TEXT, state_json TEXT, created_at TEXT);
      CREATE TABLE notes (id TEXT PRIMARY KEY, page_id TEXT, round_id TEXT, kind TEXT, ordinal INTEGER, author_json TEXT, intent TEXT, body TEXT, target_json TEXT, capture_json TEXT, resolution_json TEXT, created_at TEXT);
    `);
    db.prepare("INSERT INTO owners VALUES ('owner-a', 'agent', 'Checkout', ?, 0, NULL)").run(
      projectRoot,
    );
    db.prepare("INSERT INTO pages VALUES ('pg1', ?, ?, ?, 'owner-a', ?, ?)").run(
      pageToken,
      projectRoot,
      port,
      generation,
      createdAt,
    );
    db.prepare("INSERT INTO rounds VALUES ('R1', 'pg1', ?, ?)").run(
      '{"stage":"queued"}',
      createdAt,
    );
    db.prepare(
      "INSERT INTO notes VALUES ('N1', 'pg1', 'R1', 'sent', 1, ?, 'fix', ?, ?, ?, ?, ?)",
    ).run(
      '{"kind":"user"}',
      "Align the confirmation button",
      JSON.stringify({ kind: "element", anchor }),
      JSON.stringify({ url: createInput.url }),
      '{"status":"open"}',
      createdAt,
    );
  });

const expectedSnapshot: Iter8ReviewSnapshot = {
  available: true,
  sessions: [
    {
      ownerId: "owner-a",
      agent: "agent",
      label: "Checkout",
      cwd: projectRoot,
      state: "live",
      pageIds: ["pg1"],
    },
  ],
  pages: [
    {
      id: "pg1",
      origin: "http://pg1.localhost:4173",
      projectRoot,
      ownerId: "owner-a",
      rounds: [{ id: "R1", pageId: "pg1", stage: "queued", noteCount: 1, createdAt }],
      notes: [
        {
          id: "N1",
          pageId: "pg1",
          roundId: "R1",
          author: { kind: "user" },
          intent: "fix",
          body: "Align the confirmation button",
          selector: ["main", "button.confirm"],
          anchorLabel: "Confirm",
          path: "/confirm?step=2",
          status: "sent",
          reply: null,
          createdAt,
        },
      ],
    },
  ],
};

const instanceId = expect.stringMatching(/^[a-f0-9]{16}$/);
const readiness = (label = ".iter8", canRead = true, canWrite = false) => ({
  id: instanceId,
  label,
  canRead,
  canWrite,
});
const readableSnapshot = {
  ...expectedSnapshot,
  instances: [readiness()],
  sessions: expectedSnapshot.sessions.map((session) => ({ ...session, instanceId })),
  pages: expectedSnapshot.pages.map((page) => ({
    ...page,
    instanceId,
    generation: 7,
    served: false,
    notes: page.notes.map((note) => ({
      ...note,
      anchor: { role: "button", name: "Confirm", box: anchor.box },
      targetKind: "element",
    })),
  })),
};
const missingStoreSnapshot = { ...unavailableSnapshot, instances: [readiness(".iter8", false)] };

const setup = Effect.fnUntraced(function* (
  options: {
    readonly store?: "missing-directory" | "missing-file" | "missing-tables";
    readonly iter8Home?: "custom" | "empty" | "root" | undefined;
    readonly port?: number;
    readonly generation?: number;
  } = {},
) {
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-iter8-review-" });
  const storeDir =
    options.iter8Home === "root"
      ? home
      : path.join(home, options.iter8Home === "custom" ? "custom" : ".iter8");
  const dbPath = path.join(storeDir, "iter8.db");
  if (storeDir !== home && options.store !== "missing-directory") {
    yield* realFs.makeDirectory(storeDir);
  }
  if (options.store === undefined) {
    writeStore(dbPath, options.port, options.generation);
  } else if (options.store === "missing-tables") {
    withStore(dbPath, () => {});
  }

  const watched: Array<string> = [];
  const watchStarted = yield* Queue.unbounded<string>();
  const events = yield* PubSub.unbounded<FileSystem.WatchEvent>();
  const fs = {
    ...realFs,
    watch: (dir: string, watchOptions?: FileSystem.WatchOptions) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(events);
          watched.push(dir);
          watchOptions?.onReady?.();
          yield* Queue.offer(watchStarted, dir);
          return Stream.fromSubscription(subscription).pipe(
            Stream.filter((event) => path.dirname(event.path) === dir),
          );
        }),
      ),
  } satisfies FileSystem.FileSystem;
  const environment =
    options.iter8Home === undefined
      ? {}
      : { ITER8_HOME: options.iter8Home === "empty" ? "" : storeDir };
  const review = yield* Iter8Review.Iter8Review.pipe(
    Effect.provide(
      Iter8Review.layer.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
        Layer.provide(Layer.succeed(Path.Path, path)),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
        Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
      ),
    ),
  );
  const notify = (file: string, directory = storeDir) =>
    PubSub.publish(events, { _tag: "Update", path: path.join(directory, file) } as const);
  const setBusy = (busy: boolean) =>
    withStore(dbPath, (db) => db.prepare("UPDATE owners SET busy = ?").run(Number(busy)));

  return { review, watched, watchStarted, storeDir, dbPath, realFs, notify, setBusy, home, path };
});

const collectSnapshots = Effect.fnUntraced(function* (review: Iter8Review.Iter8Review["Service"]) {
  const seen = yield* Queue.unbounded<Iter8ReviewSnapshot>();
  yield* Stream.runForEach(review.subscribe, (snapshot) => Queue.offer(seen, snapshot)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  return seen;
});

it.effect(
  "reads the current snapshot as soon as a client subscribes, from the configured store",
  () =>
    Effect.gen(function* () {
      const { review, watched, storeDir, home, path } = yield* setup({ iter8Home: "custom" });
      expect(watched).toEqual([]);
      expect(yield* Stream.runHead(review.subscribe)).toEqual(
        Option.some({
          ...readableSnapshot,
          instances: [readiness("custom"), readiness(".iter8", false)],
        }),
      );
      expect(watched).toEqual(expect.arrayContaining([storeDir, home]));
      expect(watched).not.toContain(path.join(home, ".iter8"));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([undefined, "empty"] as const)(
  "reads the home store when ITER8_HOME is %s",
  (iter8Home) =>
    Effect.gen(function* () {
      const { review } = yield* setup({ iter8Home });
      expect(yield* Stream.runHead(review.subscribe)).toEqual(Option.some(readableSnapshot));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports an existing store with no review records as available", () =>
  Effect.gen(function* () {
    const { review, dbPath } = yield* setup();
    withStore(dbPath, (db) =>
      db.exec("DELETE FROM notes; DELETE FROM rounds; DELETE FROM pages; DELETE FROM owners"),
    );
    expect(yield* Stream.runHead(review.subscribe)).toEqual(
      Option.some({ available: true, sessions: [], pages: [], instances: [readiness()] }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("sends a changed WAL snapshot at 500 ms and suppresses an identical reread", () =>
  Effect.gen(function* () {
    const { review, notify, setBusy } = yield* setup();
    const seen = yield* collectSnapshots(review);
    expect(yield* Queue.take(seen)).toEqual(readableSnapshot);

    setBusy(true);
    yield* notify("iter8.db-wal");
    yield* TestClock.adjust("499 millis");
    expect(yield* Queue.poll(seen)).toEqual(Option.none());
    yield* TestClock.adjust("1 millis");
    expect(yield* Queue.take(seen)).toEqual({
      ...readableSnapshot,
      sessions: [{ ...readableSnapshot.sessions[0], state: "busy" }],
    });

    yield* notify("iter8.db-wal");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.poll(seen)).toEqual(Option.none());

    setBusy(false);
    yield* notify("iter8.db-wal");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(seen)).toEqual(readableSnapshot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("emits when only the content of a page note changes", () =>
  Effect.gen(function* () {
    const { review, dbPath, notify } = yield* setup();
    const seen = yield* collectSnapshots(review);
    expect(yield* Queue.take(seen)).toEqual(readableSnapshot);

    withStore(dbPath, (db) =>
      db.prepare("UPDATE notes SET body = ? WHERE id = 'N1'").run("Shorten the label"),
    );
    yield* notify("iter8.db");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(seen)).toMatchObject({
      available: true,
      sessions: readableSnapshot.sessions,
      pages: [{ id: "pg1", notes: [{ id: "N1", body: "Shorten the label" }] }],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("watches the configured store when ITER8_HOME is the user's home directory", () =>
  Effect.gen(function* () {
    const { review, home, path, dbPath, notify } = yield* setup({ iter8Home: "root" });
    const seen = yield* collectSnapshots(review);
    expect((yield* Queue.take(seen)).instances).toEqual([
      readiness(path.basename(home)),
      readiness(".iter8", false),
    ]);
    withStore(dbPath, (db) => db.exec("UPDATE pages SET generation = 25"));
    yield* notify("iter8.db");
    yield* TestClock.adjust("500 millis");
    expect((yield* Queue.take(seen)).pages.map(({ generation }) => generation)).toEqual([25]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ignores auxiliary files and measures the debounce from the latest store change", () =>
  Effect.gen(function* () {
    const { review, notify, realFs, dbPath, setBusy } = yield* setup();
    const seen = yield* collectSnapshots(review);
    expect(yield* Queue.take(seen)).toEqual(readableSnapshot);

    setBusy(true);
    yield* notify("iter8.db-shm");
    yield* notify("notes.txt");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.poll(seen)).toEqual(Option.none());

    yield* notify("iter8.db-wal");
    yield* TestClock.adjust("499 millis");
    yield* realFs.remove(dbPath);
    yield* notify("iter8.db");
    yield* TestClock.adjust("499 millis");
    expect(yield* Queue.poll(seen)).toEqual(Option.none());
    yield* TestClock.adjust("1 millis");
    expect(yield* Queue.take(seen)).toEqual(missingStoreSnapshot);
    expect(yield* Queue.poll(seen)).toEqual(Option.none());
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("delivers a store change to both concurrent subscribers", () =>
  Effect.gen(function* () {
    const { review, notify, realFs, dbPath } = yield* setup();
    const [first, second] = yield* Effect.all(
      [collectSnapshots(review), collectSnapshots(review)],
      { concurrency: "unbounded" },
    );
    expect(yield* Queue.take(first)).toEqual(readableSnapshot);
    expect(yield* Queue.take(second)).toEqual(readableSnapshot);

    yield* realFs.remove(dbPath);
    yield* notify("iter8.db");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(first)).toEqual(missingStoreSnapshot);
    expect(yield* Queue.take(second)).toEqual(missingStoreSnapshot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("attaches to a missing default home as soon as it appears on the same subscription", () =>
  Effect.gen(function* () {
    const { review, watched, watchStarted, home, storeDir, dbPath, realFs, notify } = yield* setup({
      store: "missing-directory",
    });
    const seen = yield* collectSnapshots(review);
    expect(yield* Queue.take(seen)).toEqual(missingStoreSnapshot);
    expect(watched).toEqual([home, home]);
    expect(yield* Queue.take(watchStarted)).toBe(home);
    expect(yield* Queue.take(watchStarted)).toBe(home);

    yield* realFs.makeDirectory(storeDir);
    writeStore(dbPath);
    yield* notify(".iter8", home);
    expect(yield* Queue.take(watchStarted)).toBe(storeDir);
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(seen)).toEqual(readableSnapshot);
    expect(watched).toEqual([home, home, storeDir]);

    yield* realFs.remove(dbPath);
    yield* notify("iter8.db");
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(seen)).toEqual(missingStoreSnapshot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "discovers a late alternate store (directory already present: %s)",
  (present) =>
    Effect.gen(function* () {
      const { review, watchStarted, home, storeDir, path, realFs, notify } = yield* setup({
        store: "missing-file",
      });
      const alternate = path.join(home, ".iter8-dev");
      if (present) yield* realFs.makeDirectory(alternate);
      const seen = yield* collectSnapshots(review);
      expect(yield* Queue.take(seen)).toEqual(missingStoreSnapshot);
      expect(yield* Queue.take(watchStarted)).toBe(home);
      if (present) expect(yield* Queue.take(watchStarted)).toBe(alternate);
      expect(yield* Queue.take(watchStarted)).toBe(storeDir);
      if (!present) {
        yield* realFs.makeDirectory(alternate);
        yield* notify(".iter8-dev", home);
        yield* TestClock.adjust("500 millis");
        expect(yield* Queue.take(watchStarted)).toBe(alternate);
      }
      writeStore(path.join(alternate, "iter8.db"), 4173, 42);
      yield* notify("iter8.db", alternate);
      yield* TestClock.adjust("500 millis");
      expect(yield* Queue.take(seen)).toMatchObject({
        available: true,
        instances: [readiness(".iter8", false), readiness(".iter8-dev")],
        pages: [{ id: "pg1", generation: 42, served: false }],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["missing-file", "missing-tables"] as const)(
  "reports a %s store as unavailable",
  (store) =>
    Effect.gen(function* () {
      const { review, watched, home, storeDir } = yield* setup({ store });
      expect(yield* Stream.runHead(review.subscribe)).toEqual(Option.some(missingStoreSnapshot));
      expect(watched).toEqual([home, storeDir]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("the optional-service fallback emits once and refuses all mutations", () =>
  Effect.gen(function* () {
    const review = Iter8Review.unavailable;
    expect(yield* Stream.runCollect(review.subscribe)).toEqual([unavailableSnapshot]);
    for (const call of [
      review.createNote(createInput),
      review.updateNote(updateInput),
      review.deleteNote(deleteInput),
      review.sendRound(sendInput).pipe(Effect.asVoid),
    ]) {
      expect(yield* Effect.flip(call)).toMatchObject({
        _tag: "Iter8ReviewError",
        reason: "unavailable",
      });
    }
  }),
);

interface Request {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly token: string | ReadonlyArray<string> | undefined;
  readonly body: unknown;
}

interface Reply {
  readonly status: number;
  readonly json: unknown;
}

const listen = (socketPath: string | undefined, handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, Error>((resume) => {
      const server = NodeHttp.createServer(handler);
      const ready = () => resume(Effect.succeed(server));
      server.once("error", (error) => resume(Effect.fail(error)));
      if (socketPath === undefined) server.listen(0, "127.0.0.1", ready);
      else server.listen(socketPath, ready);
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );

const listenOverlay = Effect.fnUntraced(function* (
  reply: (request: Request) => Reply | null,
  whoami: { readonly pageId: string; readonly machineId: string } = {
    pageId: "pg1",
    machineId: "machine-a",
  },
) {
  const requests: Array<Request> = [];
  const probes: Array<Request> = [];
  const server = yield* listen(undefined, (request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const entry = {
        method: request.method,
        path: request.url,
        host: request.headers.host,
        origin: request.headers.origin,
        token: request.headers["x-iter8-token"],
        body: text === "" ? undefined : JSON.parse(text),
      };
      if (entry.path === "/__iter8/whoami") {
        probes.push(entry);
        response.end(JSON.stringify(whoami));
        return;
      }
      requests.push(entry);
      const result = reply(entry);
      if (result === null) {
        response.destroy();
        return;
      }
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.json));
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP port");
  return { requests, probes, port: address.port };
});

const listenControl = (
  socketPath: string,
  port: number,
  machineId = "machine-a",
  probe = () => {},
) =>
  listen(socketPath, (request, response) => {
    probe();
    request.resume();
    response.end(JSON.stringify({ pool: [port], machineId }));
  });

const withOverlay = Effect.fnUntraced(function* (
  reply: (request: Request) => Reply | null,
  generation = 7,
) {
  const overlay = yield* listenOverlay(reply);
  const fixture = yield* setup({ port: overlay.port, generation });
  yield* listenControl(fixture.path.join(fixture.storeDir, "control.sock"), overlay.port);
  return { ...fixture, ...overlay };
});

const storedDraft = {
  intent: "change",
  body: "Use the same spacing",
  target: { kind: "element", anchor: { ...anchor, renderGeneration: 4 } },
  anchorStatus: "moved",
  capture: {
    url: "http://pg1.localhost:4173/plans?draft=1",
    theme: "light",
    omittedParts: ["screenshot"],
  },
} as const;
const userDraft = { id: "N2", author: { kind: "user" }, ...storedDraft };
const agentDraft = { id: "N3", author: { kind: "agent" }, ...storedDraft };

it.live(
  "routes duplicate page ids through the serving instance and uses only its token for writes",
  () =>
    Effect.gen(function* () {
      const stale = yield* listenOverlay(() => ({ status: 500, json: {} }), {
        machineId: "other-machine",
        pageId: "pg1",
      });
      const served = yield* listenOverlay(({ path, method }) =>
        path === "/__iter8/rounds"
          ? { status: 200, json: { outcome: "accepted", round: { id: "R9" } } }
          : method === "GET"
            ? { status: 200, json: [userDraft] }
            : method === "DELETE"
              ? { status: 200, json: { ok: true } }
              : { status: 201, json: { id: "N2" } },
      );
      const { review, home, storeDir, realFs, path } = yield* setup({ port: stale.port });
      const alternateHome = path.join(home, ".iter8-dev");
      const alternateToken = "alternate-page-token";
      yield* realFs.makeDirectory(alternateHome);
      writeStore(path.join(alternateHome, "iter8.db"), served.port, 51, alternateToken);
      yield* listenControl(path.join(storeDir, "control.sock"), stale.port);
      yield* listenControl(path.join(alternateHome, "control.sock"), served.port);

      const snapshot = Option.getOrThrow(yield* Stream.runHead(review.subscribe));
      const [primary, alternate] = snapshot.instances ?? [];
      expect(snapshot.instances).toEqual([
        readiness(".iter8", true, true),
        readiness(".iter8-dev", true, true),
      ]);
      expect(primary?.id).not.toBe(alternate?.id);
      expect(
        snapshot.pages.map(({ id, instanceId, generation, served }) => [
          id,
          instanceId,
          generation,
          served,
        ]),
      ).toEqual([
        ["pg1", primary?.id, 7, false],
        ["pg1", alternate?.id, 51, true],
      ]);
      expect(snapshot.sessions.map(({ ownerId, instanceId }) => [ownerId, instanceId])).toEqual([
        ["owner-a", primary?.id],
        ["owner-a", alternate?.id],
      ]);
      if (primary === undefined || alternate === undefined)
        return yield* Effect.die("Expected both instances");
      for (const call of [
        review.createNote({ ...createInput, instanceId: primary.id }),
        review.updateNote({ ...updateInput, instanceId: primary.id }),
        review.deleteNote({ ...deleteInput, instanceId: primary.id }),
        review.sendRound({ ...sendInput, instanceId: primary.id }).pipe(Effect.asVoid),
        review.createNote({ ...createInput, instanceId: "unknown-instance" }),
      ]) {
        expect(yield* Effect.flip(call)).toMatchObject({
          reason: "unavailable",
          detail: expect.stringMatching(/\.iter8|unknown-instance/),
        });
      }

      yield* review.createNote({ ...createInput, instanceId: alternate.id });
      yield* review.updateNote({ ...updateInput, instanceId: alternate.id });
      yield* review.deleteNote({ ...deleteInput, instanceId: alternate.id });
      expect(yield* review.sendRound(sendInput)).toEqual({ outcome: "accepted", roundId: "R9" });
      expect(stale.requests).toEqual([]);
      expect(served.requests.map(({ method, path, token }) => [method, path, token])).toEqual([
        ["POST", "/__iter8/drafts", alternateToken],
        ["GET", "/__iter8/drafts", alternateToken],
        ["PUT", "/__iter8/drafts/N2", alternateToken],
        ["DELETE", "/__iter8/drafts/N2", alternateToken],
        ["GET", "/__iter8/drafts", alternateToken],
        ["POST", "/__iter8/rounds", alternateToken],
      ]);
      expect(served.requests.at(-1)?.body).toEqual({
        idempotencyKey: "checkout-request-01",
        noteIds: ["N2"],
        generation: 51,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["missing-control", "unadvertised-port"] as const)(
  "refuses every write without sending any token for a %s page",
  (mode) =>
    Effect.gen(function* () {
      const overlay = yield* listenOverlay(() => ({ status: 500, json: {} }));
      const { review, path, storeDir } = yield* setup({ port: overlay.port });
      if (mode === "unadvertised-port") {
        yield* listenControl(path.join(storeDir, "control.sock"), overlay.port === 1 ? 2 : 1);
      }
      for (const call of [
        review.createNote(createInput),
        review.updateNote(updateInput),
        review.deleteNote(deleteInput),
        review.sendRound(sendInput).pipe(Effect.asVoid),
      ]) {
        expect(yield* Effect.flip(call)).toMatchObject({
          reason: "unavailable",
          detail: expect.stringContaining(".iter8"),
        });
      }
      expect(overlay.requests).toEqual([]);
      expect(overlay.probes).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "resolves a shared port by machine identity when both controls advertise the same port",
  () =>
    Effect.gen(function* () {
      const overlay = yield* listenOverlay(() => ({
        status: 200,
        json: { outcome: "accepted", round: { id: "R9" } },
      }));
      const { review, home, storeDir, realFs, path } = yield* setup({ port: overlay.port });
      const alternate = path.join(home, ".iter8-dev");
      yield* realFs.makeDirectory(alternate);
      writeStore(path.join(alternate, "iter8.db"), overlay.port, 22, "shared-port-token");
      yield* listenControl(path.join(storeDir, "control.sock"), overlay.port, "stale-machine");
      yield* listenControl(path.join(alternate, "control.sock"), overlay.port);
      const snapshot = Option.getOrThrow(yield* Stream.runHead(review.subscribe));
      expect(snapshot.pages.map(({ served }) => served)).toEqual([false, true]);
      expect(yield* review.sendRound({ ...sendInput, noteIds: ["N4"] })).toEqual({
        outcome: "accepted",
        roundId: "R9",
      });
      expect(overlay.requests.map(({ path, token, body }) => [path, token, body])).toEqual([
        [
          "/__iter8/rounds",
          "shared-port-token",
          {
            idempotencyKey: "checkout-request-01",
            generation: 22,
            noteIds: ["N4"],
          },
        ],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("marks a failed write unavailable in the next snapshot and keeps the stored notes", () =>
  Effect.gen(function* () {
    const { review, port } = yield* withOverlay(() => ({ status: 503, json: {} }));
    const seen = yield* collectSnapshots(review);
    expect(yield* Queue.take(seen)).toMatchObject({
      instances: [readiness(".iter8", true, true)],
      pages: [{ served: true }],
    });
    expect(yield* Effect.flip(review.createNote(createInput))).toMatchObject({
      reason: "unavailable",
      detail: expect.stringContaining(".iter8"),
    });
    expect(yield* Queue.take(seen)).toEqual({
      ...readableSnapshot,
      pages: readableSnapshot.pages.map((page) => ({
        ...page,
        origin: `http://pg1.localhost:${port}`,
      })),
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["service.lock", "control.sock"] as const)(
  "reprobes only the affected instance after a %s event",
  (file) =>
    Effect.gen(function* () {
      const overlay = yield* listenOverlay(() => ({ status: 500, json: {} }));
      const { review, home, path, realFs, storeDir, notify } = yield* setup({ port: overlay.port });
      const alternate = path.join(home, ".iter8-dev");
      yield* realFs.makeDirectory(alternate);
      writeStore(path.join(alternate, "iter8.db"), overlay.port);
      let primaryProbes = 0;
      let otherProbes = 0;
      yield* listenControl(path.join(storeDir, "control.sock"), overlay.port, "machine-a", () => {
        primaryProbes += 1;
      });
      const socket = path.join(alternate, "control.sock");
      yield* listenControl(socket, overlay.port, "machine-a", () => {
        otherProbes += 1;
      });
      const seen = yield* collectSnapshots(review);
      expect((yield* Queue.take(seen)).pages.map(({ served }) => served)).toEqual([true, true]);
      expect([primaryProbes, otherProbes, overlay.probes.length]).toEqual([1, 1, 2]);

      yield* realFs.remove(socket);
      yield* notify(file, alternate);
      yield* TestClock.adjust("500 millis");
      const snapshot = yield* Queue.take(seen);
      expect(snapshot.instances).toEqual([
        readiness(".iter8", true, true),
        readiness(".iter8-dev", true, false),
      ]);
      expect(snapshot.pages.map(({ served }) => served)).toEqual([true, false]);
      expect([primaryProbes, otherProbes, overlay.probes.length]).toEqual([1, 1, 2]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replays identical explicit round fields after a lost response and a store change", () =>
  Effect.gen(function* () {
    const rounds = new Map<string, string>();
    const { review, requests, dbPath } = yield* withOverlay(({ method, body }) => {
      if (method === "GET") return { status: 200, json: [userDraft] };
      const { idempotencyKey } = body as { idempotencyKey: string };
      const roundId = rounds.get(idempotencyKey);
      if (roundId !== undefined) {
        return { status: 200, json: { outcome: "accepted", round: { id: roundId } } };
      }
      rounds.set(idempotencyKey, "R12");
      return null;
    });
    const input = { ...sendInput, generation: 0, noteIds: ["N81", "N19"] as const };
    expect(yield* Effect.flip(review.sendRound(input))).toMatchObject({ reason: "unavailable" });
    withStore(dbPath, (db) => db.exec("UPDATE pages SET generation = 40"));
    expect(yield* review.sendRound(input)).toEqual({ outcome: "accepted", roundId: "R12" });
    const payload = {
      idempotencyKey: "checkout-request-01",
      generation: 0,
      noteIds: ["N81", "N19"],
    };
    expect(requests.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/__iter8/rounds", payload],
      ["POST", "/__iter8/rounds", payload],
    ]);
    expect([...rounds.values()]).toEqual(["R12"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("uses a single explicit note id while falling back to the stored generation", () =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(() => ({
      status: 200,
      json: { outcome: "accepted", round: { id: "R17" } },
    }));
    expect(yield* review.sendRound({ ...sendInput, noteIds: ["N91"] })).toEqual({
      outcome: "accepted",
      roundId: "R17",
    });
    expect(requests.map(({ path, body }) => [path, body])).toEqual([
      [
        "/__iter8/rounds",
        { idempotencyKey: "checkout-request-01", generation: 7, noteIds: ["N91"] },
      ],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps one keyed draft when create loses its response and is retried", () =>
  Effect.gen(function* () {
    const drafts: Array<string> = [];
    const draftsByKey = new Map<string, string>();
    const { review, requests } = yield* withOverlay(({ body }) => {
      const { idempotencyKey } = body as { idempotencyKey?: string };
      const replay = idempotencyKey === undefined ? undefined : draftsByKey.get(idempotencyKey);
      if (replay !== undefined) return { status: 200, json: { id: replay } };
      const id = `N${drafts.length + 2}`;
      drafts.push(id);
      if (idempotencyKey !== undefined) draftsByKey.set(idempotencyKey, id);
      return drafts.length === 1 ? null : { status: 201, json: { id } };
    });
    const input = { ...createInput, idempotencyKey: "draft-request-12" };
    expect(yield* Effect.flip(review.createNote(input))).toMatchObject({ reason: "unavailable" });
    yield* review.createNote(input);
    expect(drafts).toEqual(["N2"]);
    yield* review.createNote({ ...input, idempotencyKey: "draft-request-13" });
    expect(drafts).toEqual(["N2", "N3"]);
    expect(
      requests.map(({ path, body }) => [
        path,
        (body as { idempotencyKey?: string }).idempotencyKey,
      ]),
    ).toEqual([
      ["/__iter8/drafts", "draft-request-12"],
      ["/__iter8/drafts", "draft-request-12"],
      ["/__iter8/drafts", "draft-request-13"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("creates an anchored region draft from the supplied box and viewport", () =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(() => ({ status: 201, json: { id: "N2" } }));
    yield* review.createNote({
      pageId: "pg1",
      intent: "question",
      body: "Should we use the full viewport?",
      url: "http://pg1.localhost:4173/summary",
      theme: "light",
      region: { x: 0, y: 0, width: 801, height: 403 },
      viewport: { width: 1001, height: 502, devicePixelRatio: 1.5 },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: "/__iter8/drafts",
      method: "POST",
      token,
      body: {
        intent: "question",
        body: "Should we use the full viewport?",
        anchorStatus: "anchored",
        target: {
          kind: "region",
          box: { x: 0, y: 0, width: 801, height: 403 },
          viewport: { width: 1001, height: 502, devicePixelRatio: 1.5 },
        },
      },
    });
    expect((requests[0]!.body as { target: unknown }).target).not.toHaveProperty("anchor");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["ownerless", "gone", "missing-owner"] as const)(
  "pairs a %s page before sending and reuses the attached generation on retry",
  (ownerState) =>
    Effect.gen(function* () {
      let storePath = "";
      let sent = false;
      const { review, requests, dbPath } = yield* withOverlay(({ path }) => {
        if (path === "/__iter8/attach") {
          withStore(storePath, (db) =>
            db.exec("UPDATE pages SET owner_id = 'owner-b', generation = 13"),
          );
          return { status: 200, json: { outcome: "accepted", pairing: { generation: 13 } } };
        }
        if (!sent) {
          sent = true;
          return null;
        }
        return { status: 200, json: { outcome: "accepted", round: { id: "R18" } } };
      });
      storePath = dbPath;
      withStore(dbPath, (db) => {
        db.prepare("INSERT INTO owners VALUES ('owner-b', 'agent', 'Agent B', ?, 0, NULL)").run(
          projectRoot,
        );
        if (ownerState === "ownerless") db.exec("UPDATE pages SET owner_id = NULL");
        if (ownerState === "gone")
          db.exec("UPDATE owners SET gone_reason = 'ended' WHERE id = 'owner-a'");
        if (ownerState === "missing-owner") db.exec("DELETE FROM owners WHERE id = 'owner-a'");
      });
      const input = {
        ...sendInput,
        generation: 3,
        noteIds: ["N2"] as const,
        attachOwnerId: "owner-b",
      };
      expect(yield* Effect.flip(review.sendRound(input))).toMatchObject({ reason: "unavailable" });
      expect(yield* review.sendRound(input)).toEqual({ outcome: "accepted", roundId: "R18" });
      const round = { idempotencyKey: "checkout-request-01", generation: 13, noteIds: ["N2"] };
      expect(requests.map(({ path, body }) => [path, body])).toEqual([
        ["/__iter8/attach", { owner: "owner-b" }],
        ["/__iter8/rounds", round],
        ["/__iter8/rounds", round],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  ["not-live", "session-gone"],
  ["unknown-owner", "no-pairing"],
  ["session-gone", "session-gone"],
  ["no-pairing", "no-pairing"],
] as const)("maps attach refusal %s and sends no round", ([refusal, reason]) =>
  Effect.gen(function* () {
    const { review, requests, dbPath } = yield* withOverlay(() => ({
      status: 200,
      json: { outcome: "refused", reason: refusal, sessions: [] },
    }));
    withStore(dbPath, (db) => db.exec("UPDATE pages SET owner_id = NULL"));
    const input = {
      ...sendInput,
      generation: 3,
      noteIds: ["N2"] as const,
      attachOwnerId: "owner-b",
    };
    expect(yield* review.sendRound(input)).toEqual({ outcome: "refused", reason });
    expect(requests.map(({ path, body }) => [path, body])).toEqual([
      ["/__iter8/attach", { owner: "owner-b" }],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([false, true])("retains the live owner on send (busy: %s)", (busy) =>
  Effect.gen(function* () {
    const { review, requests, setBusy } = yield* withOverlay(() => ({
      status: 200,
      json: { outcome: "accepted", round: { id: "R19" } },
    }));
    setBusy(busy);
    const input = {
      ...sendInput,
      generation: 3,
      noteIds: ["N2"] as const,
      attachOwnerId: "owner-b",
    };
    expect(yield* review.sendRound(input)).toEqual({ outcome: "accepted", roundId: "R19" });
    expect(requests.map(({ path, body }) => [path, body])).toEqual([
      [
        "/__iter8/rounds",
        { idempotencyKey: "checkout-request-01", generation: 3, noteIds: ["N2"] },
      ],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not move an owner selected by a concurrent send", () =>
  Effect.gen(function* () {
    let storePath = "";
    const { review, requests, dbPath } = yield* withOverlay(({ path }) => {
      if (path === "/__iter8/attach") {
        withStore(storePath, (db) =>
          db.exec("UPDATE pages SET owner_id = 'owner-b', generation = 13"),
        );
        return { status: 200, json: { outcome: "accepted", pairing: { generation: 13 } } };
      }
      return { status: 200, json: { outcome: "refused", reason: "stale-generation" } };
    });
    storePath = dbPath;
    withStore(dbPath, (db) => {
      db.exec("UPDATE pages SET owner_id = NULL");
      for (const owner of ["owner-b", "owner-c"]) {
        db.prepare("INSERT INTO owners VALUES (?, 'agent', 'Agent', ?, 0, NULL)").run(
          owner,
          projectRoot,
        );
      }
    });
    const input = { ...sendInput, generation: 3, noteIds: ["N2"] as const };
    yield* Effect.all(
      [
        review.sendRound({ ...input, attachOwnerId: "owner-b" }),
        review.sendRound({
          ...input,
          idempotencyKey: "another-send-key",
          attachOwnerId: "owner-c",
        }),
      ],
      { concurrency: "unbounded" },
    );
    expect(
      requests.filter(({ path }) => path === "/__iter8/attach").map(({ body }) => body),
    ).toEqual([{ owner: "owner-b" }]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("posts every user draft in overlay order with the page generation and caller key", () =>
  Effect.gen(function* () {
    const { review, requests, port } = yield* withOverlay(({ method }) =>
      method === "GET"
        ? { status: 200, json: [{ ...userDraft, id: "N8" }, agentDraft, userDraft] }
        : { status: 200, json: { outcome: "accepted", round: { id: "R9" } } },
    );

    expect(yield* review.sendRound(sendInput)).toEqual({ outcome: "accepted", roundId: "R9" });
    const pageAccess = {
      host: `pg1.localhost:${port}`,
      origin: `http://pg1.localhost:${port}`,
      token,
    };
    expect(requests).toEqual([
      { ...pageAccess, method: "GET", path: "/__iter8/drafts", body: undefined },
      {
        ...pageAccess,
        method: "POST",
        path: "/__iter8/rounds",
        body: { idempotencyKey: "checkout-request-01", noteIds: ["N8", "N2"], generation: 7 },
      },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("passes through a repeated key and reads a new pairing generation when retried", () =>
  Effect.gen(function* () {
    let posts = 0;
    const { review, requests, dbPath } = yield* withOverlay(({ method }) => {
      if (method === "GET") return { status: 200, json: [userDraft] };
      posts += 1;
      return {
        status: 200,
        json:
          posts === 1
            ? { outcome: "refused", reason: "stale-generation" }
            : { outcome: "accepted", round: { id: "R5" } },
      };
    }, 0);

    const input = { pageId: "pg1", idempotencyKey: "request1" };
    expect(yield* review.sendRound(input)).toEqual({
      outcome: "refused",
      reason: "stale-generation",
    });
    withStore(dbPath, (db) => db.prepare("UPDATE pages SET generation = 1 WHERE id = 'pg1'").run());
    expect(yield* review.sendRound(input)).toEqual({ outcome: "accepted", roundId: "R5" });
    expect(requests.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
      { idempotencyKey: "request1", noteIds: ["N2"], generation: 0 },
      { idempotencyKey: "request1", noteIds: ["N2"], generation: 1 },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["session-gone", "no-pairing"] as const)("returns iter8's %s refusal", (reason) =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(({ method }) =>
      method === "GET"
        ? { status: 200, json: [userDraft] }
        : { status: 200, json: { outcome: "refused", reason } },
    );
    const input = { pageId: "pg1", idempotencyKey: "a".repeat(100) };
    expect(yield* review.sendRound(input)).toEqual({ outcome: "refused", reason });
    expect(requests.at(1)?.body).toEqual({
      idempotencyKey: "a".repeat(100),
      noteIds: ["N2"],
      generation: 7,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const probeNoteId = /^N[1-9][0-9]*$/;

it.live.each([
  { name: "empty", drafts: [] },
  { name: "agent-only", drafts: [agentDraft] },
])("rejects $name draft lists when iter8 knows no round for the key", ({ drafts }) =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(({ method }) =>
      method === "GET" ? { status: 200, json: drafts } : { status: 404, json: {} },
    );
    expect(yield* Effect.flip(review.sendRound(sendInput))).toMatchObject({
      _tag: "Iter8ReviewError",
      reason: "rejected",
      detail: "no drafts",
    });
    expect(requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/__iter8/drafts"],
      ["POST", "/__iter8/rounds"],
    ]);
    const probe = requests.at(1)?.body as { noteIds: ReadonlyArray<string> } | undefined;
    expect(probe?.noteIds).toHaveLength(1);
    expect(probe?.noteIds[0]).toMatch(probeNoteId);
    expect(probe?.noteIds[0]).not.toBe(agentDraft.id);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("refuses an empty page when iter8 answers the key with a refusal", () =>
  Effect.gen(function* () {
    const { review } = yield* withOverlay(({ method }) =>
      method === "GET"
        ? { status: 200, json: [] }
        : { status: 200, json: { outcome: "refused", reason: "no-pairing", pairing: null } },
    );
    expect(yield* Effect.flip(review.sendRound(sendInput))).toMatchObject({
      reason: "rejected",
      detail: "no drafts",
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a retry after a lost response returns the original round; another key is refused", () =>
  Effect.gen(function* () {
    let drafts: ReadonlyArray<unknown> = [userDraft];
    const roundByKey = new Map<string, string>();
    // Models iter8: a send consumes the drafts, and a known key is answered before notes are checked.
    const { review } = yield* withOverlay(({ method, body }) => {
      if (method === "GET") return { status: 200, json: drafts };
      const { idempotencyKey } = body as { idempotencyKey: string };
      const known = roundByKey.get(idempotencyKey);
      if (known !== undefined) {
        return { status: 200, json: { outcome: "accepted", round: { id: known } } };
      }
      if (drafts.length === 0) return { status: 404, json: {} };
      roundByKey.set(idempotencyKey, "R9");
      drafts = [];
      return { status: 200, json: { outcome: "accepted", round: { id: "R9" } } };
    });

    expect(yield* review.sendRound(sendInput)).toEqual({ outcome: "accepted", roundId: "R9" });
    expect(yield* review.sendRound(sendInput)).toEqual({ outcome: "accepted", roundId: "R9" });
    expect(
      yield* Effect.flip(review.sendRound({ ...sendInput, idempotencyKey: "another-request-02" })),
    ).toMatchObject({ _tag: "Iter8ReviewError", reason: "rejected", detail: "no drafts" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  { name: "malformed", reply: { status: 200, json: { id: "N2" } }, reason: "incompatible" },
  { name: "refused", reply: { status: 403, json: {} }, reason: "rejected" },
])("propagates a $name draft read without writing a round or draft", ({ reply, reason }) =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(() => reply);
    expect(yield* Effect.flip(review.sendRound(sendInput))).toMatchObject({
      _tag: "Iter8ReviewError",
      reason,
    });
    expect(yield* Effect.flip(review.updateNote(updateInput))).toMatchObject({
      _tag: "Iter8ReviewError",
      reason,
    });
    expect(requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/__iter8/drafts"],
      ["GET", "/__iter8/drafts"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "preserves the selected draft's target, anchor status and capture while replacing intent and body",
  () =>
    Effect.gen(function* () {
      const { review, requests } = yield* withOverlay(({ method }) =>
        method === "GET"
          ? {
              status: 200,
              json: [
                { ...agentDraft, id: "N2", capture: null },
                { ...userDraft, id: "N8", anchorStatus: "unanchored" },
                userDraft,
              ],
            }
          : { status: 200, json: { id: "N2" } },
      );
      expect(yield* review.updateNote(updateInput)).toBeUndefined();
      expect(requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
        { method: "GET", path: "/__iter8/drafts", body: undefined },
        {
          method: "PUT",
          path: "/__iter8/drafts/N2",
          body: {
            intent: "keep",
            body: "",
            target: storedDraft.target,
            anchorStatus: "moved",
            capture: storedDraft.capture,
          },
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["", "N3", "N99"])(
  "does not write an edit for an unset or non-user draft id %j",
  (noteId) =>
    Effect.gen(function* () {
      const { review, requests } = yield* withOverlay(() => ({
        status: 200,
        json: [userDraft, agentDraft],
      }));
      expect(yield* Effect.flip(review.updateNote({ ...updateInput, noteId }))).toMatchObject({
        _tag: "Iter8ReviewError",
        reason: "unknown-note",
      });
      expect(requests.map(({ method, path }) => [method, path])).toEqual([
        ["GET", "/__iter8/drafts"],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("creates a picked draft and deletes the named note through the overlay", () =>
  Effect.gen(function* () {
    const { review, requests } = yield* withOverlay(({ method }) =>
      method === "POST" ? { status: 201, json: { id: "N2" } } : { status: 200, json: { ok: true } },
    );
    expect(yield* review.createNote(createInput)).toBeUndefined();
    expect(yield* review.deleteNote(deleteInput)).toBeUndefined();
    expect(requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      {
        method: "POST",
        path: "/__iter8/drafts",
        body: {
          intent: "fix",
          body: "Align the confirmation button",
          target: { kind: "element", anchor: { ...anchor, renderGeneration: 0 } },
          anchorStatus: "anchored",
          capture: {
            completeness: "partial",
            omittedParts: [
              "landmark",
              "surroundingText",
              "computedStyles",
              "consoleErrors",
              "screenshot",
              "sourceLead",
            ],
            url: "http://pg1.localhost:4173/confirm?step=2",
            viewport: { width: 1200, height: 720, devicePixelRatio: 2 },
            theme: "dark",
          },
        },
      },
      { method: "DELETE", path: "/__iter8/drafts/N2", body: undefined },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["", "pg99"])("returns unknown-page on all mutations of page %j", (pageId) =>
  Effect.gen(function* () {
    const { review } = yield* setup();
    for (const result of [
      review.createNote({ ...createInput, pageId }),
      review.updateNote({ ...updateInput, pageId }),
      review.deleteNote({ ...deleteInput, pageId }),
      review.sendRound({ ...sendInput, pageId }).pipe(Effect.asVoid),
    ]) {
      expect(yield* Effect.flip(result)).toMatchObject({
        _tag: "Iter8ReviewError",
        reason: "unknown-page",
      });
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

const reviewMethods = [
  WS_METHODS.iter8SubscribeReview,
  WS_METHODS.iter8CreateNote,
  WS_METHODS.iter8UpdateNote,
  WS_METHODS.iter8DeleteNote,
  WS_METHODS.iter8SendRound,
] as const;

const sendRoundRpc = WsRpcGroup.requests.get(WS_METHODS.iter8SendRound);
if (sendRoundRpc?._tag !== "iter8.sendRound") throw new Error("Expected the iter8.sendRound RPC");
const isSendRoundPayload = Schema.is(sendRoundRpc.payloadSchema);

it.each([
  { key: undefined, valid: false },
  { key: 12345678, valid: false },
  { key: "", valid: false },
  { key: "a".repeat(7), valid: false },
  { key: "a".repeat(8), valid: true },
  { key: "a".repeat(100), valid: true },
  { key: "a".repeat(101), valid: false },
])("validates the round key at the RPC boundary ($key)", ({ key, valid }) => {
  const payload = key === undefined ? { pageId: "pg1" } : { pageId: "pg1", idempotencyKey: key };
  expect(isSendRoundPayload(payload)).toBe(valid);
});

it.each([
  [{ generation: -1 }, false],
  [{ generation: 0 }, true],
  [{ generation: 1.5 }, false],
  [{ generation: "1" }, false],
  [{ noteIds: [] }, false],
  [{ noteIds: ["N2"] }, true],
  [{ noteIds: ["N2", 3] }, false],
] as const)("validates explicit send fields at the RPC boundary (%j)", (fields, valid) => {
  expect(isSendRoundPayload({ ...sendInput, ...fields })).toBe(valid);
});

it.effect("lets read-only clients subscribe and denies every mutation before its handler", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
          (typeof reviewMethods)[number]
        > => !(reviewMethods as ReadonlyArray<string>).includes(tag),
      ),
    );
    const handled: Array<string> = [];
    const record = (method: string) =>
      Effect.sync(() => {
        handled.push(method);
      });
    const accepted = { outcome: "accepted", roundId: "R9" } as const;
    const handlers = group.toLayer({
      [WS_METHODS.iter8SubscribeReview]: () => Stream.make(expectedSnapshot),
      [WS_METHODS.iter8CreateNote]: () => record("create"),
      [WS_METHODS.iter8UpdateNote]: () => record("update"),
      [WS_METHODS.iter8DeleteNote]: () => record("delete"),
      [WS_METHODS.iter8SendRound]: () => record("send").pipe(Effect.as(accepted)),
    });
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(yield* Stream.runCollect(reader[WS_METHODS.iter8SubscribeReview]({}))).toEqual([
      expectedSnapshot,
    ]);

    for (const call of [
      reader[WS_METHODS.iter8CreateNote](createInput),
      reader[WS_METHODS.iter8UpdateNote](updateInput),
      reader[WS_METHODS.iter8DeleteNote](deleteInput),
      reader[WS_METHODS.iter8SendRound](sendInput).pipe(Effect.asVoid),
    ]) {
      expect(yield* Effect.flip(call)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredScope: AuthOrchestrationOperateScope,
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }
    expect(handled).toEqual([]);

    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    yield* operator[WS_METHODS.iter8CreateNote](createInput);
    yield* operator[WS_METHODS.iter8UpdateNote](updateInput);
    yield* operator[WS_METHODS.iter8DeleteNote](deleteInput);
    expect(yield* operator[WS_METHODS.iter8SendRound](sendInput)).toEqual(accepted);
    expect(handled).toEqual(["create", "update", "delete", "send"]);
    expect(
      yield* Stream.runCollect(operator[WS_METHODS.iter8SubscribeReview]({})).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    });
  }),
);
