// oxlint-disable effecttsgo/node-builtin-import -- The test serves a plain HTTP proxy.
import type * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import type * as NodeNet from "node:net";

import { expect, it, vi } from "@effect/vitest";

import * as SpawnWorker from "../process/SpawnWorker.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** A resolver whose lookups stay pending until the test settles them, with a clock it moves. */
const heldResolver = (concurrent: number) => {
  const held = new Map<
    string,
    {
      readonly lookup: Promise<unknown>;
      readonly resolve: (addresses: typeof LOOPBACK) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  const started: Array<string> = [];
  let time = 0;
  /** Settles `host`'s lookup; done once the gate has passed the result on and admitted the next. */
  const settle = (
    host: string,
    how: (lookup: NonNullable<ReturnType<typeof held.get>>) => void,
  ) => {
    const lookup = held.get(host)!;
    held.delete(host);
    how(lookup);
    // Registered after the gate's own handlers, so it runs after them.
    return lookup.lookup.then(
      () => {},
      () => {},
    );
  };
  const names = PeerNameLookup.make(
    {
      concurrent,
      lookup: (host) => {
        started.push(host);
        const { promise, resolve, reject } = Promise.withResolvers<typeof LOOPBACK>();
        held.set(host, { lookup: promise, resolve, reject });
        return promise;
      },
    },
    () => time,
  );
  return {
    started,
    inFlight: () => held.size,
    /** Asks as a connecting socket does: the address, or the lookup's error. */
    ask: (host: string) =>
      new Promise<string | NodeJS.ErrnoException>((resolve) => {
        names.lookup(host, {}, (error, address) =>
          resolve(error ?? (typeof address === "string" ? address : "")),
        );
      }),
    advance: (ms: number) => {
      time += ms;
    },
    answer: (host: string) => settle(host, (lookup) => lookup.resolve(LOOPBACK)),
    fail: (host: string, error: Error = notFound()) =>
      settle(host, (lookup) => lookup.reject(error)),
  };
};

const slowNames = (count: number) => Array.from({ length: count }, (_, i) => `slow-${i}.example`);
const notFound = () => Object.assign(new Error("not found"), { code: "ENOTFOUND" });

it("queues names past the limit instead of refusing them", async () => {
  const resolver = heldResolver(3);
  const hosts = Array.from({ length: 9 }, (_, i) => `peer-${i}.example`);
  const asked = hosts.map(resolver.ask);
  expect(resolver.started).toEqual(hosts.slice(0, 3));
  for (const host of hosts) {
    await resolver.answer(host);
  }
  expect(await Promise.all(asked)).toEqual(hosts.map(() => "127.0.0.1"));
  expect(resolver.started).toEqual(hosts);
});

it("looks a name up once however many connections wait on it, and passes its error on", async () => {
  const resolver = heldResolver(32);
  const asked = [1, 2, 3].map(() => resolver.ask("gone.example"));
  expect(resolver.started).toEqual(["gone.example"]);
  const error = notFound();
  await resolver.fail("gone.example", error);
  expect(await Promise.all(asked)).toEqual([error, error, error]);
});

it("keeps lookups of names that never answer within the limit, and known slow names in few slots", async () => {
  // 28 lookups at once, 7 of them for names known to be slow.
  const resolver = heldResolver(28);
  const slow = slowNames(90);
  // Three listings ask for every name; their requests give up, the lookups cannot.
  for (let round = 0; round < 3; round += 1) {
    for (const host of [...slow, "healthy.example"]) void resolver.ask(host);
  }
  expect(resolver.inFlight()).toBe(28);
  expect(resolver.started).toEqual(slow.slice(0, 28));

  // The resolver gives up on them: they are now known to be slow, and what queued behind
  // them has had nobody waiting for longer than a request lasts, so it is not looked up.
  resolver.advance(10_001);
  await Promise.all(slow.slice(0, 28).map((host) => resolver.fail(host)));
  expect(resolver.inFlight()).toBe(0);

  for (const host of slow.slice(0, 28)) void resolver.ask(host);
  const healthy = resolver.ask("healthy.example");
  expect(resolver.started.slice(28)).toEqual([...slow.slice(0, 7), "healthy.example"]);
  await resolver.answer("healthy.example");
  expect(await healthy).toBe("127.0.0.1");
});

it("looks a name up at once while the names of every other peer, never seen before, are held", async () => {
  const resolver = heldResolver(PeerNameLookup.WORKER_CONCURRENT);
  const slow = slowNames(90);
  for (const host of slow) void resolver.ask(host);
  const healthy = resolver.ask("healthy.example");
  expect(resolver.started).toEqual([...slow, "healthy.example"]);
  await resolver.answer("healthy.example");
  expect(await healthy).toBe("127.0.0.1");
});

it("holds names back while the resolver starts, and does not call them slow for it", async () => {
  const start = Promise.withResolvers<void>();
  let starting: Promise<void> | undefined = start.promise;
  const lookedUp: Array<string> = [];
  let time = 0;
  const names = PeerNameLookup.make(
    {
      concurrent: 4,
      ready: () => starting,
      lookup: (host) => {
        lookedUp.push(host);
        return host.startsWith("slow") ? new Promise(() => {}) : Promise.resolve(LOOPBACK);
      },
    },
    () => time,
  );
  const ask = (host: string) =>
    new Promise<string>((resolve) => {
      names.lookup(host, {}, (_error, address) => resolve(String(address)));
    });
  const asked = ask("healthy.example");
  expect(lookedUp).toEqual([]);
  time += 3_500;
  expect(names.startingMillis()).toBe(3_500);
  starting = undefined;
  start.resolve();
  expect(await asked).toBe("127.0.0.1");
  expect(names.startingMillis()).toBe(3_500);

  // The one slot for names known to be slow is taken; a name the start held up is not behind it.
  void ask("slow-0.example");
  time += 10_001;
  void ask("slow-1.example");
  void ask("healthy.example");
  expect(lookedUp).toEqual([
    "healthy.example",
    "slow-0.example",
    "slow-1.example",
    "healthy.example",
  ]);
});

it("caps the Windows lookup worker pool to avoid committing 2 GiB of thread stacks", () => {
  const base = {
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
  };
  const win = PeerNameLookup.makeWorkerResolver({ ...base, platform: "win32" });
  const linux = PeerNameLookup.makeWorkerResolver({ ...base, platform: "linux" });
  const darwin = PeerNameLookup.makeWorkerResolver({ ...base, platform: "darwin" });
  expect(win.concurrent).toBe(16);
  expect(linux.concurrent).toBe(128);
  expect(darwin.concurrent).toBe(128);
});

it("resolves names in a worker process, which is started again after it ends", async () => {
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "win32",
  });
  try {
    const first = await resolver.lookup("localhost", { all: true });
    expect(first.map((found) => found.address)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]),
    );
    resolver.close();
    const again = await resolver.lookup("localhost", { all: true, family: 4 });
    expect(again.map((found) => found.family)).toContain(4);
  } finally {
    resolver.close();
  }
});

it("stops the worker process when idle and starts a new one on the next lookup", async () => {
  const exited = Promise.withResolvers<number | undefined>();
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "win32",
    idleTimeoutMs: 50,
    onWorkerExit: (pid) => {
      exited.resolve(pid);
    },
  });
  try {
    expect(resolver.pid()).toBeUndefined();
    const first = await resolver.lookup("localhost", { all: true });
    expect(first.length).toBeGreaterThan(0);
    const firstPid = resolver.pid();
    expect(firstPid).toBeTypeOf("number");

    expect(await exited.promise).toBe(firstPid);
    expect(resolver.pid()).toBeUndefined();

    const second = await resolver.lookup("localhost", { all: true, family: 4 });
    expect(second.map((found) => found.family)).toContain(4);
    const secondPid = resolver.pid();
    expect(secondPid).toBeTypeOf("number");
    expect(secondPid).not.toBe(firstPid);
  } finally {
    resolver.close();
  }
});

it("starts the Windows worker process off the server's thread, first and after an idle stop", async () => {
  // CreateProcess holds the thread that calls it, for seconds on a busy Windows machine.
  const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
    "node:child_process",
  );
  const spawn = vi.spyOn(childProcess, "spawn");
  NodeModule.syncBuiltinESMExports();
  const exited = Promise.withResolvers<void>();
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "win32",
    idleTimeoutMs: 50,
    onWorkerExit: () => exited.resolve(),
  });
  try {
    expect(await resolver.lookup("localhost", { all: true })).not.toEqual([]);
    await exited.promise;
    expect(await resolver.lookup("localhost", { all: true })).not.toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(0);
  } finally {
    resolver.close();
    spawn.mockRestore();
    NodeModule.syncBuiltinESMExports();
  }
});

it("answers from a running Windows worker while another launch is held in process creation", async () => {
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "win32",
  });
  let held: ReturnType<typeof SpawnWorker.spawnPiped> | undefined;
  try {
    expect(await resolver.lookup("localhost", { all: true })).not.toEqual([]);
    // A launcher thread waits for the lock as it would for a slow CreateProcess of its own.
    Atomics.store(SpawnWorker.windowsSpawnLock, 0, -1);
    held = SpawnWorker.spawnPiped(process.execPath, ["-e", ""], {});
    expect(await resolver.lookup("localhost", { all: true })).not.toEqual([]);
    expect(held.pid).toBeUndefined();
  } finally {
    Atomics.store(SpawnWorker.windowsSpawnLock, 0, 0);
    Atomics.notify(SpawnWorker.windowsSpawnLock, 0);
    resolver.close();
    held?.kill();
  }
});

it("starts no second Windows worker for a name that waited on a start its owner closed", async () => {
  const exited = Promise.withResolvers<void>();
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "win32",
    onWorkerExit: () => exited.resolve(),
  });
  let starts = 0;
  const names = PeerNameLookup.make(
    {
      ...resolver,
      ready: () => {
        starts += 1;
        return resolver.ready();
      },
    },
    Date.now,
  );
  const ask = () =>
    new Promise<NodeJS.ErrnoException | string>((resolve) => {
      names.lookup("localhost", {}, (error, address) => resolve(error ?? String(address)));
    });
  try {
    // The start waits for the lock as it would in a slow CreateProcess.
    Atomics.store(SpawnWorker.windowsSpawnLock, 0, -1);
    const asked = ask();
    resolver.close();
    expect(await asked).toMatchObject({ code: "EAI_AGAIN" });
    Atomics.store(SpawnWorker.windowsSpawnLock, 0, 0);
    Atomics.notify(SpawnWorker.windowsSpawnLock, 0);
    await exited.promise;
    expect(starts).toBe(1);
    expect(resolver.pid()).toBeUndefined();
    // The resolver is still good for whoever asks after that.
    expect(await ask()).toMatch(/^(127\.0\.0\.1|::1)$/);
  } finally {
    Atomics.store(SpawnWorker.windowsSpawnLock, 0, 0);
    Atomics.notify(SpawnWorker.windowsSpawnLock, 0);
    resolver.close();
  }
});

it("leaves a name to the proxy when the request goes through one", async () => {
  const proxy = NodeHttp.createServer((request, response) => {
    response.end(`proxied ${request.url}`);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const lookedUp: Array<string> = [];
  const names = PeerNameLookup.make(
    {
      concurrent: 2,
      // This machine resolves nothing: only the proxy knows the peer's name.
      lookup: (host) => {
        lookedUp.push(host);
        return Promise.reject(notFound());
      },
    },
    Date.now,
  );
  const peers = PeerNameLookup.makeFetch(names.lookup, {
    httpProxy: `http://127.0.0.1:${(proxy.address() as NodeNet.AddressInfo).port}`,
    noProxy: "direct.example",
  });
  try {
    const response = await peers.fetch(
      "http://peer.tailnet.example:3773/.well-known/t3/environment",
    );
    expect(await response.text()).toBe(
      "proxied http://peer.tailnet.example:3773/.well-known/t3/environment",
    );
    expect(lookedUp).toEqual([]);
    // A name the proxy settings exclude is still looked up here, through the gate.
    await expect(peers.fetch("http://direct.example:3773/")).rejects.toThrow();
    expect(lookedUp).toEqual(["direct.example"]);
  } finally {
    await peers.close();
    await new Promise((resolve) => proxy.close(resolve));
  }
});
