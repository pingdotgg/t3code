import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createSandboxOperations, sandboxOperationAtom } from "./sandbox-operation";

function setup() {
  const registry = AtomRegistry.make();
  const operations = createSandboxOperations(registry);
  const shown = () => registry.get(sandboxOperationAtom);
  const begin = (sandboxName = "api-fix") =>
    operations.begin({ kind: "open", sandboxName, message: "Waking api-fix…" });
  return { operations, shown, begin };
}

describe("sandbox operations", () => {
  it("shows the stage and the latest log lines while running", () => {
    const { begin, shown } = setup();
    const operation = begin()!;
    operation.log("Booting…  ");
    operation.log("");
    operation.log(undefined);
    operation.stage("Connecting to api-fix…");
    expect(shown()).toEqual({
      kind: "open",
      sandboxName: "api-fix",
      phase: "running",
      message: "Connecting to api-fix…",
      logs: ["Booting…"],
    });
  });

  it("keeps a pairing link out of the log", () => {
    const { begin, shown } = setup();
    const operation = begin()!;
    operation.log("Pairing URL: https://sandbox.example/pair#token=SECRET");
    operation.log("open https://sandbox.example/pair?token=SECRET to connect");
    expect(shown()?.logs).toEqual([]);
  });

  it("keeps only the last 80 log lines", () => {
    const { begin, shown } = setup();
    const operation = begin()!;
    for (let line = 1; line <= 85; line += 1) operation.log(`line ${line}`);
    expect(shown()?.logs).toHaveLength(80);
    expect(shown()?.logs.at(0)).toBe("line 6");
    expect(shown()?.logs.at(-1)).toBe("line 85");
  });

  it("leaves a failed operation on screen with its reason until it is dismissed", () => {
    const { begin, shown, operations } = setup();
    const operation = begin()!;
    operation.log("Error: quota");
    operation.finish("The cloud refused to make it.");
    expect(shown()).toMatchObject({
      phase: "failed",
      message: "The cloud refused to make it.",
      logs: ["Error: quota"],
    });
    operations.dismiss();
    expect(shown()).toBeNull();
  });

  it("clears an operation that finished or was cancelled", () => {
    const { begin, shown } = setup();
    begin()!.finish();
    expect(shown()).toBeNull();
  });

  it("refuses a second operation while one runs, and takes one after it ends", () => {
    const { begin, shown } = setup();
    const first = begin()!;
    expect(begin("docs")).toBeNull();
    expect(shown()?.sandboxName).toBe("api-fix");
    first.finish("failed");
    expect(begin("docs")).not.toBeNull();
    expect(shown()).toMatchObject({ sandboxName: "docs", phase: "running" });
  });

  it("aborts the running operation on cancel and does not dismiss it", () => {
    const { begin, shown, operations } = setup();
    const operation = begin()!;
    operations.dismiss();
    expect(shown()?.phase).toBe("running");
    operations.cancel();
    expect(operation.signal.aborted).toBe(true);
  });

  it("ignores updates from an operation that already ended", () => {
    const { begin, shown } = setup();
    const first = begin()!;
    first.finish();
    const second = begin("docs")!;
    first.stage("late");
    first.log("late");
    first.finish("late failure");
    expect(shown()).toEqual({
      kind: "open",
      sandboxName: "docs",
      phase: "running",
      message: "Waking api-fix…",
      logs: [],
    });
    second.finish();
  });
});
