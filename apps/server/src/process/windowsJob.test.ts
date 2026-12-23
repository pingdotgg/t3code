import * as NodeModule from "node:module";

import { afterEach, assert, describe, it, vi } from "@effect/vitest";

import { windowsKillJob } from "./windowsJob.ts";

// The same CommonJS exports object windowsJob.ts loads, so kernel32 can be faked on any host.
const ffiRs = NodeModule.createRequire(import.meta.url)("ffi-rs") as typeof import("ffi-rs");

const JOB = 1n;
const AGENT = 100;
const DAEMON = 200;

/** A job holding an agent and a gpg-agent; `failure` breaks one kernel32 call. */
const fakeJob = (failure?: { readonly call: string; readonly throws: boolean }) => {
  const members = new Set([AGENT, DAEMON]);
  const calls: Array<string> = [];
  vi.spyOn(ffiRs, "open").mockImplementation(() => {});
  vi.spyOn(ffiRs, "createPointer").mockReturnValue([]);
  vi.spyOn(ffiRs, "unwrapPointer").mockReturnValue([]);
  vi.spyOn(ffiRs, "load").mockImplementation((({
    funcName,
    paramsValue,
  }: {
    funcName: string;
    paramsValue: ReadonlyArray<unknown>;
  }) => {
    if (failure?.call === funcName) {
      if (failure.throws) throw new Error(`${funcName} failed`);
      return 0;
    }
    if (funcName === "CreateJobObjectW") return JOB;
    if (funcName === "OpenProcess") return BigInt(paramsValue[2] as number);
    if (funcName === "GetProcessTimes") return 0;
    if (funcName === "WaitForSingleObject") return Promise.resolve(0);
    if (funcName === "QueryInformationJobObject") {
      const list = paramsValue[2] as Buffer;
      list.writeUInt32LE(members.size, 0);
      list.writeUInt32LE(members.size, 4);
      [...members].forEach((pid, i) => list.writeBigUInt64LE(BigInt(pid), 8 + i * 8));
    }
    if (funcName === "QueryFullProcessImageNameW") {
      const [handle, , image, size] = paramsValue as [bigint, number, Buffer, Buffer];
      const path = Number(handle) === DAEMON ? "gpg-agent.exe" : "claude.exe";
      image.write(path, "utf16le");
      size.writeUInt32LE(path.length, 0);
    }
    if (funcName === "IsProcessInJob") (paramsValue[2] as Buffer).writeUInt32LE(1, 0);
    if (funcName === "TerminateProcess") members.delete(Number(paramsValue[0]));
    if (funcName === "TerminateJobObject") calls.push("endJob");
    if (funcName === "CloseHandle" && paramsValue[0] === JOB) calls.push("closeJob");
    return 1;
  }) as unknown as typeof ffiRs.load);
  return { members, calls };
};

const stopSparingDaemon = () =>
  windowsKillJob(AGENT)!.stop((executable) => executable === "gpg-agent.exe");

describe("windowsKillJob sparing stop", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("closes the job around a spared daemon without ending it", async () => {
    const { members, calls } = fakeJob();
    await stopSparingDaemon();
    assert.deepStrictEqual([...members], [DAEMON]);
    assert.deepStrictEqual(calls, ["closeJob"]);
  });

  it.each([
    { call: "QueryInformationJobObject", throws: false },
    { call: "QueryInformationJobObject", throws: true },
    { call: "TerminateProcess", throws: true },
  ])("ends the whole job when $call fails (throws: $throws)", async (failure) => {
    const { calls } = fakeJob(failure);
    await stopSparingDaemon();
    assert.deepStrictEqual(calls, ["endJob", "closeJob"]);
  });
});
