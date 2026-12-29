// oxlint-disable effecttsgo/node-builtin-import -- The test serves a plain HTTP proxy and inspects worker child-process streams.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { expect, it, vi } from "@effect/vitest";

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

interface FakeWorker {
  readonly child: NodeChildProcess.ChildProcess;
  readonly stdin: NodeStream.PassThrough | null | undefined;
  readonly stdout: NodeStream.PassThrough | undefined;
  readonly writes: Array<string>;
  readonly kill: ReturnType<typeof vi.fn>;
}

const makeFakeWorker = (options?: {
  readonly pid?: number | undefined;
  readonly nullStdin?: boolean;
  readonly undefinedStdio?: boolean;
  readonly failWrite?: boolean | ((writeIndex: number) => boolean);
}): FakeWorker => {
  const stdout = options?.undefinedStdio ? undefined : new NodeStream.PassThrough();
  const writes: Array<string> = [];
  const stdin = options?.undefinedStdio
    ? undefined
    : options?.nullStdin
      ? null
      : new NodeStream.PassThrough({
          write(chunk, _encoding, callback) {
            const writeIndex = writes.length;
            writes.push(String(chunk));
            const shouldFail =
              typeof options?.failWrite === "function"
                ? options.failWrite(writeIndex)
                : Boolean(options?.failWrite);
            if (shouldFail) {
              callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
              return;
            }
            callback();
          },
        });
  const emitter = new NodeEvents.EventEmitter();
  const kill = vi.fn(() => {
    (child as { killed: boolean }).killed = true;
    return true;
  });
  const child = Object.assign(emitter, {
    pid: options !== undefined && "pid" in options ? options.pid : 1001,
    stdin,
    stdout,
    stderr: null,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill,
  }) as unknown as NodeChildProcess.ChildProcess;
  return { child, stdin, stdout, writes, kill };
};

const withFakeWorkers = async (
  workers: ReadonlyArray<FakeWorker>,
  run: (resolver: ReturnType<typeof PeerNameLookup.makeWorkerResolver>) => Promise<void>,
  idleTimeoutMs?: number,
) => {
  let index = 0;
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "linux",
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    spawn: (() => {
      const next = workers[index++];
      if (next === undefined) throw new Error("Unexpected extra worker spawn");
      return next.child;
    }) as typeof NodeChildProcess.spawn,
  });
  try {
    await run(resolver);
  } finally {
    resolver.close();
  }
};

it("ignores stray non-JSON stdout and rejects malformed replies without crashing or hanging", async () => {
  const fake = makeFakeWorker();
  await withFakeWorkers([fake], async (resolver) => {
    const first = resolver.lookup("noise.example", { all: true });
    const firstId = (JSON.parse(fake.writes[0]!) as { id: number }).id;
    fake.stdout!.write("stray startup banner\nnull\n123\n{}\n");
    fake.stdout!.write(`${JSON.stringify({ id: firstId, addresses: LOOPBACK })}\n`);
    expect(await first).toEqual(LOOPBACK);

    const badAddresses = resolver.lookup("bad-addresses.example", { all: true });
    const badAddressesId = (JSON.parse(fake.writes[1]!) as { id: number }).id;
    fake.stdout!.write(`${JSON.stringify({ id: badAddressesId, addresses: null })}\n`);
    await expect(badAddresses).rejects.toMatchObject({ code: "EAI_AGAIN" });

    const missingFields = resolver.lookup("missing-fields.example", { all: true });
    const missingFieldsId = (JSON.parse(fake.writes[2]!) as { id: number }).id;
    fake.stdout!.write(`${JSON.stringify({ id: missingFieldsId })}\n`);
    await expect(missingFields).rejects.toMatchObject({ code: "EAI_AGAIN" });

    const healthy = resolver.lookup("after-malformed.example", { all: true });
    const healthyId = (JSON.parse(fake.writes[3]!) as { id: number }).id;
    fake.stdout!.write(`${JSON.stringify({ id: healthyId, addresses: LOOPBACK })}\n`);
    expect(await healthy).toEqual(LOOPBACK);
  });
});

it("closes the stdout readline interface when the worker is closed, exits, or idles out", async () => {
  const first = makeFakeWorker({ pid: 2001 });
  const second = makeFakeWorker({ pid: 2002 });
  const third = makeFakeWorker({ pid: 2003 });
  vi.useFakeTimers();
  try {
    await withFakeWorkers(
      [first, second, third],
      async (resolver) => {
        const pending = resolver.lookup("in-flight.example", { all: true });
        expect(first.stdout!.listenerCount("data")).toBeGreaterThan(0);

        resolver.close();
        await expect(pending).rejects.toMatchObject({ code: "EAI_AGAIN" });
        expect(first.kill).toHaveBeenCalledTimes(1);
        expect(first.stdout!.listenerCount("data")).toBe(0);

        const afterRestart = resolver.lookup("after-restart.example", { all: true });
        const secondId = (JSON.parse(second.writes[0]!) as { id: number }).id;
        expect(second.stdout!.listenerCount("data")).toBeGreaterThan(0);
        second.stdout!.write(`${JSON.stringify({ id: secondId, addresses: LOOPBACK })}\n`);
        expect(await afterRestart).toEqual(LOOPBACK);

        second.child.emit("exit", 0, null);
        expect(second.stdout!.listenerCount("data")).toBe(0);

        const beforeIdle = resolver.lookup("before-idle.example", { all: true });
        const thirdId = (JSON.parse(third.writes[0]!) as { id: number }).id;
        third.stdout!.write(`${JSON.stringify({ id: thirdId, addresses: LOOPBACK })}\n`);
        expect(await beforeIdle).toEqual(LOOPBACK);

        vi.advanceTimersByTime(50);
        expect(resolver.pid()).toBeUndefined();
        expect(third.stdin!.writableEnded).toBe(true);
        expect(third.stdout!.listenerCount("data")).toBe(0);
      },
      50,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("rejects or respawns instead of hanging when worker stdin is null, ended, or fails to write", async () => {
  const nullStdin = makeFakeWorker({ pid: 3001, nullStdin: true });
  const endedStdin = makeFakeWorker({ pid: 3002 });
  const writeFailing = makeFakeWorker({ pid: 3003, failWrite: true });
  const healthy = makeFakeWorker({ pid: 3004 });

  await withFakeWorkers([nullStdin, endedStdin, writeFailing, healthy], async (resolver) => {
    await expect(resolver.lookup("null-stdin.example", { all: true })).rejects.toMatchObject({
      code: "EAI_AGAIN",
    });
    expect(nullStdin.kill).toHaveBeenCalledTimes(1);
    expect(nullStdin.stdout!.listenerCount("data")).toBe(0);

    const okFirst = resolver.lookup("before-end.example", { all: true });
    const okFirstId = (JSON.parse(endedStdin.writes[0]!) as { id: number }).id;
    endedStdin.stdout!.write(`${JSON.stringify({ id: okFirstId, addresses: LOOPBACK })}\n`);
    expect(await okFirst).toEqual(LOOPBACK);

    // Simulate stdin ending before the worker's exit event arrives; the next lookup respawns.
    endedStdin.stdin!.end();
    await expect(resolver.lookup("write-fails.example", { all: true })).rejects.toMatchObject({
      code: "EAI_AGAIN",
    });
    expect(endedStdin.kill).toHaveBeenCalledTimes(1);
    expect(endedStdin.stdout!.listenerCount("data")).toBe(0);
    expect(writeFailing.kill).toHaveBeenCalledTimes(1);
    expect(writeFailing.stdout!.listenerCount("data")).toBe(0);

    const respawned = resolver.lookup("recovered.example", { all: true });
    const respawnedId = (JSON.parse(healthy.writes[0]!) as { id: number }).id;
    healthy.stdout!.write(`${JSON.stringify({ id: respawnedId, addresses: LOOPBACK })}\n`);
    expect(await respawned).toEqual(LOOPBACK);
    expect(resolver.pid()).toBe(3004);
  });
});

it("handles spawn failures with undefined stdio without unhandled error events and falls back in-process", async () => {
  const emfileWorker = makeFakeWorker({ pid: undefined, undefinedStdio: true });
  let spawnCalls = 0;
  const resolver = PeerNameLookup.makeWorkerResolver({
    executable: process.execPath,
    isExecutable: false,
    environment: process.env,
    platform: "linux",
    spawn: (() => {
      spawnCalls += 1;
      process.nextTick(() => {
        emfileWorker.child.emit(
          "error",
          Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }),
        );
      });
      return emfileWorker.child;
    }) as typeof NodeChildProcess.spawn,
  });
  try {
    await expect(resolver.lookup("emfile.example", { all: true })).rejects.toMatchObject({
      code: "EAI_AGAIN",
    });
    expect(emfileWorker.child.listenerCount("error")).toBeGreaterThan(0);
    await new Promise<void>((resolve) => process.nextTick(resolve));

    const fallback = await resolver.lookup("localhost", { all: true });
    expect(fallback.map((found) => found.address)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]),
    );
    expect(spawnCalls).toBe(1);
  } finally {
    resolver.close();
  }
});

it("closes retired workers that still have in-flight lookups on close()", async () => {
  const retiredOnEndedStdin = makeFakeWorker({ pid: 4001 });
  const activeReplacement = makeFakeWorker({ pid: 4002 });
  await withFakeWorkers([retiredOnEndedStdin, activeReplacement], async (resolver) => {
    const first = resolver.lookup("retired-ended.example", { all: true });
    retiredOnEndedStdin.stdin!.end();
    const second = resolver.lookup("replacement.example", { all: true });

    expect(retiredOnEndedStdin.kill).not.toHaveBeenCalled();
    expect(retiredOnEndedStdin.stdout!.listenerCount("data")).toBeGreaterThan(0);

    resolver.close();
    await expect(first).rejects.toMatchObject({ code: "EAI_AGAIN" });
    await expect(second).rejects.toMatchObject({ code: "EAI_AGAIN" });
    expect(retiredOnEndedStdin.kill).toHaveBeenCalledTimes(1);
    expect(retiredOnEndedStdin.stdout!.listenerCount("data")).toBe(0);
    expect(activeReplacement.kill).toHaveBeenCalledTimes(1);
    expect(activeReplacement.stdout!.listenerCount("data")).toBe(0);
  });

  const retiredOnWriteFailure = makeFakeWorker({
    pid: 4003,
    failWrite: (writeIndex) => writeIndex === 1,
  });
  await withFakeWorkers([retiredOnWriteFailure], async (resolver) => {
    const first = resolver.lookup("still-in-flight.example", { all: true });
    await expect(resolver.lookup("fails-write.example", { all: true })).rejects.toMatchObject({
      code: "EAI_AGAIN",
    });

    expect(retiredOnWriteFailure.kill).not.toHaveBeenCalled();
    expect(retiredOnWriteFailure.stdout!.listenerCount("data")).toBeGreaterThan(0);

    resolver.close();
    await expect(first).rejects.toMatchObject({ code: "EAI_AGAIN" });
    expect(retiredOnWriteFailure.kill).toHaveBeenCalledTimes(1);
    expect(retiredOnWriteFailure.stdout!.listenerCount("data")).toBe(0);
  });
});
