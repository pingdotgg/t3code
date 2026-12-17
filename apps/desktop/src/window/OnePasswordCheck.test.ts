import { expect, it } from "vite-plus/test";
import { checkOnePassword, makeRequestChecks } from "./OnePasswordCheck.ts";

it("only checks local sign-in and identity after signature validation", async () => {
  const calls: Array<readonly string[]> = [];
  expect(
    await checkOnePassword(async (path, args) => {
      calls.push([path, ...args]);
      return true;
    }),
  ).toBe("connected");
  expect(calls[0]?.[0]).toBe("/usr/bin/codesign");
  expect(calls[0]?.[2]).toContain("com.1password.op");
  expect(calls.slice(1)).toEqual([
    ["/opt/homebrew/bin/op", "signin"],
    ["/opt/homebrew/bin/op", "whoami"],
  ]);
});

it("stops after cancellation and does not report a failed identity check as success", async () => {
  for (const reject of ["signin", "whoami"]) {
    const commands: string[] = [];
    const result = await checkOnePassword(async (_, args) => {
      commands.push(args[0]!);
      return args[0] !== reject;
    });
    expect(result).toBe("incomplete");
    expect(commands.at(-1)).toBe(reject);
  }
});

it("never runs an unsigned binary", async () => {
  expect(
    await checkOnePassword(async (path) => {
      expect(path).toBe("/usr/bin/codesign");
      return false;
    }),
  ).toBe("missing");
});

it("starts on both opted-in Macs and stops outstanding checks on the first accepted reply", async () => {
  const signals: AbortSignal[] = [];
  const clients = [0, 1].map(() =>
    makeRequestChecks(async (signal) => {
      signals.push(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return "incomplete";
    }),
  );
  for (const client of clients) client.observe("card", true);
  expect(signals).toHaveLength(0);
  for (const client of clients) {
    client.enable(true);
    client.observe("card", true);
    client.observe("card", true);
    client.observe("other", false);
  }
  expect(signals.map((s) => s.aborted)).toEqual([false, false]);
  for (const client of clients) client.observe("card", false);
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  for (const client of clients) {
    client.observe("card", true);
    client.observe("next", true);
    client.observe("card", false);
    client.enable(false);
  }
  expect(signals.map((s) => s.aborted)).toEqual([true, true, true, true]);
});

it("cannot start another CLI command after cancellation", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const result = await checkOnePassword(async (_, args, signal) => {
    expect(signal).toBe(controller.signal);
    calls.push(args[0]!);
    if (args[0] === "signin") controller.abort();
    return true;
  }, controller.signal);
  expect(result).toBe("incomplete");
  expect(calls).toEqual(["--verify", "signin"]);
});

it("rechecks eligibility on opt-in and starts only a still-open request", () => {
  const signals: AbortSignal[] = [];
  const checks = makeRequestChecks(async (signal) => {
    signals.push(signal);
    return "connected";
  });
  let trusted = true;
  checks.observe("closed", true);
  checks.observe("closed", false);
  checks.observe("stale", true, () => trusted);
  checks.observe("open", true);
  checks.observe("open", true);
  expect(signals).toHaveLength(0);
  trusted = false;
  checks.enable(true);
  expect(signals).toHaveLength(1);
  checks.observe("open", false);
  expect(signals[0]?.aborted).toBe(true);
  expect(signals).toHaveLength(1);
});

it("serializes checks and drops queued requests that close before their turn", async () => {
  const first = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const calls: AbortSignal[] = [];
  const checks = makeRequestChecks(async (signal) => {
    calls.push(signal);
    if (calls.length === 1) await first.promise;
    else {
      secondStarted.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }
    return "connected";
  });
  checks.enable(true);
  checks.observe("one", true);
  checks.observe("two", true);
  checks.observe("two", false);
  checks.observe("three", true);
  expect(calls).toHaveLength(1);
  first.resolve();
  await secondStarted.promise;
  expect(calls).toHaveLength(2);
  checks.observe("three", false);
  expect(calls[1]?.aborted).toBe(true);
  checks.enable(false);
  expect(calls).toHaveLength(2);
});
