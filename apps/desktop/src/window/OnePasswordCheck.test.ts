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
