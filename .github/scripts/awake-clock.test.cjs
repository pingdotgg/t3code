const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const { test } = require("node:test");

const { awakeClockFor, awakeNow } = require("./awake-clock.cjs");

/** A node:ffi whose library `name` has the one function `symbol`; `opened` counts its opens. */
function fakeFfi(name, symbol, call) {
  const fake = { opened: 0 };
  fake.load = () => ({
    dlopen(library, signatures) {
      fake.opened += 1;
      assert.equal(library, name);
      assert.deepEqual(Object.keys(signatures), [symbol]);
      return { functions: { [symbol]: call } };
    },
  });
  return fake;
}

const HOUR_MS = 60 * 60_000;

test("a Windows awake clock reads the kernel's count that leaves out sleep, in milliseconds", () => {
  let awakeMs = 5 * HOUR_MS;
  const ffi = fakeFfi("KernelBase.dll", "QueryUnbiasedInterruptTimePrecise", (count) => {
    count[0] = BigInt(awakeMs) * 10_000n;
  });
  const clock = awakeClockFor("win32", ffi.load);
  assert.equal(ffi.opened, 0, "opened the library before the first read");
  const started = clock();
  assert.equal(started, 5 * HOUR_MS);
  // The PC sleeps here: the count stands still until it wakes.
  assert.equal(clock() - started, 0);
  awakeMs += 1500;
  assert.equal(clock() - started, 1500);
  assert.equal(ffi.opened, 1);
});

test("a Mac's awake clock reads CLOCK_UPTIME_RAW, in milliseconds", () => {
  const ffi = fakeFfi("/usr/lib/libSystem.B.dylib", "clock_gettime_nsec_np", (id) => {
    assert.equal(id, 8);
    return 153_885_715_500_000n;
  });
  const clock = awakeClockFor("darwin", ffi.load);
  assert.deepEqual([clock(), clock()], [153_885_715.5, 153_885_715.5]);
  assert.equal(ffi.opened, 1);
});

test("Linux reads its monotonic clock, which stops in a suspend, and opens no library", (t) => {
  t.mock.method(performance, "now", () => 42_000);
  assert.equal(awakeClockFor("linux", () => assert.fail("loaded node:ffi"))(), 42_000);
});

test("reading the clock prints no warning of its own, and other warnings still print", () => {
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      'require(process.argv[1]).awakeNow(); process.emitWarning("still warns", "ExperimentalWarning");',
      require.resolve("./awake-clock.cjs"),
    ],
    // Warnings the environment silences would hide the one this test expects to see.
    {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, NODE_NO_WARNINGS: "", NODE_OPTIONS: "" },
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /ExperimentalWarning: still warns/);
  assert.doesNotMatch(child.stderr, /FFI/);
});

test(
  "this machine's kernel answers with the time awake since boot",
  // oxlint-disable-next-line t3code/no-global-process-runtime -- A standalone node:test file has no Effect runtime.
  { skip: !["darwin", "win32"].includes(process.platform) },
  () => {
    const read = awakeNow();
    // performance.now() counts from this process's start, seconds or days after boot. os.uptime() counts sleep too.
    assert.ok(read > process.uptime() * 1000 + 1000, `${read} ms awake is this process's age`);
    assert.ok(read <= (os.uptime() + 2) * 1000, `${read} ms awake, ${os.uptime()} s since boot`);
    assert.ok(awakeNow() >= read);
  },
);
