import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32";
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
// AssignProcessToJobObject needs the first two rights; GetProcessTimes needs the third.
const ASSIGN_ACCESS = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
// A process can deny any one right, and that fails the whole open: ask only for what ending needs.
const END_ACCESS = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
const TH32CS_SNAPPROCESS = 0x2;
const JOB_OBJECT_BASIC_LIMIT_INFORMATION = 2;
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x8;
const IMAGE_PATH_CHARS = 32_768;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    ffi = loaded;
  }
  return ffi;
};

const call = (funcName: string, params: ReadonlyArray<bigint | number>, returnsHandle: boolean) => {
  const { DataType, load } = loadFfi();
  return load({
    library: KERNEL32,
    funcName,
    retType: returnsHandle ? DataType.BigInt : DataType.I32,
    paramsType: params.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
    paramsValue: [...params],
  }) as bigint | number;
};

/** Calls `funcName(handle, ...outs)` with each buffer as an out-parameter; returns what it wrote. */
const callWithBuffers = (funcName: string, handle: bigint, buffers: ReadonlyArray<Buffer>) => {
  const { DataType, arrayConstructor, createPointer, load, restorePointer, unwrapPointer } =
    loadFfi();
  const types = buffers.map((buffer) =>
    arrayConstructor({ type: DataType.U8Array, length: buffer.length }),
  );
  const pointers = createPointer({ paramsType: types, paramsValue: [...buffers] });
  const ok =
    load({
      library: KERNEL32,
      funcName,
      retType: DataType.I32,
      paramsType: [DataType.BigInt, ...buffers.map(() => DataType.External)],
      paramsValue: [handle, ...unwrapPointer(pointers)],
    }) !== 0;
  if (!ok) return undefined;
  const written = restorePointer({
    retType: types,
    paramsValue: pointers,
  }) as unknown as number[][];
  return written.map((bytes) => Buffer.from(bytes));
};

const openProcess = (pid: number, access: number) =>
  call("OpenProcess", [access, 0, pid], true) as bigint;

/** Creation time as a FILETIME count; GetProcessTimes also writes exit, kernel and user times. */
const creationTime = (process: bigint) =>
  callWithBuffers(
    "GetProcessTimes",
    process,
    [0, 1, 2, 3].map(() => Buffer.alloc(8)),
  )?.[0]?.readBigUInt64LE(0);

const parentByPid = () => {
  const parents = new Map<number, number>();
  const snapshot = call("CreateToolhelp32Snapshot", [TH32CS_SNAPPROCESS, 0], true) as bigint;
  if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return parents;
  try {
    let next = "Process32FirstW";
    for (;;) {
      const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
      entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
      const read = callWithBuffers(next, snapshot, [entry])?.[0];
      if (read === undefined) return parents;
      parents.set(read.readUInt32LE(8), read.readUInt32LE(32));
      next = "Process32NextW";
    }
  } finally {
    call("CloseHandle", [snapshot], false);
  }
};

const assign = (job: bigint, process: bigint) =>
  call("AssignProcessToJobObject", [job, process], false) !== 0;

// JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
const jobPids = (job: bigint) => {
  const { DataType, load } = loadFfi();
  let capacity = 64;
  while (capacity <= 65536) {
    const buffer = Buffer.alloc(8 + capacity * 8);
    const ok = load({
      library: KERNEL32,
      funcName: "QueryInformationJobObject",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32, DataType.BigInt],
      paramsValue: [job, 3, buffer, buffer.length, 0n],
    });
    const assigned = buffer.readUInt32LE(0);
    const count = buffer.readUInt32LE(4);
    if (assigned > capacity) {
      capacity = assigned;
      continue;
    }
    if (ok === 0 || count > capacity) break;
    return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
  }
  return [];
};

/** Calls `funcName(...params, out)` with `out` as the last parameter, written in place. */
const callWithOut = (funcName: string, params: ReadonlyArray<bigint | number>, out: Buffer) => {
  const { DataType, load } = loadFfi();
  return (
    load({
      library: KERNEL32,
      funcName,
      retType: DataType.I32,
      paramsType: [
        ...params.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
        DataType.U8Array,
      ],
      paramsValue: [...params, out],
    }) !== 0
  );
};

const isInJob = (process: bigint, job: bigint) => {
  const result = Buffer.alloc(4);
  return callWithOut("IsProcessInJob", [process, job], result) && result.readUInt32LE(0) !== 0;
};

const imagePath = (process: bigint) => {
  const { DataType, load } = loadFfi();
  const image = Buffer.alloc(IMAGE_PATH_CHARS * 2);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(IMAGE_PATH_CHARS, 0);
  const ok = load({
    library: KERNEL32,
    funcName: "QueryFullProcessImageNameW",
    retType: DataType.I32,
    paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U8Array],
    paramsValue: [process, 0, image, size],
  });
  return ok === 0 ? undefined : image.toString("utf16le", 0, size.readUInt32LE(0) * 2);
};

// JOBOBJECT_BASIC_LIMIT_INFORMATION on 64-bit Windows: LimitFlags at 16, ActiveProcessLimit at 40.
const limitActiveProcesses = (job: bigint, limit: number | undefined) => {
  const info = Buffer.alloc(64);
  if (limit !== undefined) {
    info.writeUInt32LE(JOB_OBJECT_LIMIT_ACTIVE_PROCESS, 16);
    info.writeUInt32LE(limit, 40);
  }
  const { DataType, load } = loadFfi();
  load({
    library: KERNEL32,
    funcName: "SetInformationJobObject",
    retType: DataType.I32,
    paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32],
    paramsValue: [job, JOB_OBJECT_BASIC_LIMIT_INFORMATION, info, info.length],
  });
};

/**
 * Ends the job's processes except those whose executable `spare` accepts. A process cannot leave
 * its job, so when one is spared the others are ended one by one, each through a handle checked
 * to be a member of this job: a pid the job listed can already belong to a process outside it.
 * Meanwhile the job admits no new process, so the ones listed are all there is to end.
 */
const terminateJob = (job: bigint, spare: (executable: string) => boolean) => {
  const members: Array<bigint> = [];
  try {
    limitActiveProcesses(job, 1);
    let spared = false;
    for (const pid of jobPids(job)) {
      const member = openProcess(pid, END_ACCESS);
      if (member === 0n) continue;
      const executable = isInJob(member, job) ? imagePath(member) : "";
      if (executable === "") call("CloseHandle", [member], false);
      else if (executable !== undefined && spare(executable)) {
        spared = true;
        call("CloseHandle", [member], false);
      } else members.push(member);
    }
    if (!spared) {
      call("TerminateJobObject", [job, 1], false);
      return;
    }
    for (const member of members) call("TerminateProcess", [member, 1], false);
  } finally {
    // The spared processes keep running in the job and must be able to start their helpers.
    limitActiveProcesses(job, undefined);
    for (const member of members) call("CloseHandle", [member], false);
  }
};

/**
 * A launcher such as cmd.exe for a `.cmd` shim can start the real agent before it joins the job,
 * so its descendants that already run join too. Only processes created after the root count: a
 * process whose parent died keeps that parent's pid, which Windows reuses.
 */
const assignDescendants = (job: bigint, rootPid: number, rootCreated: bigint) => {
  const parents = parentByPid();
  const held = new Set([rootPid]);
  const seen = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, parent] of parents) {
      if (seen.has(pid) || !held.has(parent)) continue;
      seen.add(pid);
      const child = openProcess(pid, ASSIGN_ACCESS);
      if (child === 0n) continue;
      const created = creationTime(child);
      if (created !== undefined && created >= rootCreated && assign(job, child)) {
        held.add(pid);
        grew = true;
      }
      call("CloseHandle", [child], false);
    }
  }
};

/**
 * Puts a running process and what it has started so far in a new job object. What they start
 * later joins the job and stays in it after its launching shell exits, so ending the job also
 * ends background work no tree kill reaches. Undefined when the process could not be put in a job.
 */
export interface WindowsKillJob {
  /** Ends the job's processes, except those whose executable path `spare` accepts. */
  readonly stop: (spare: (executable: string) => boolean) => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  try {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    const target = openProcess(pid, ASSIGN_ACCESS);
    const assigned = target !== 0n && assign(job, target);
    const created = assigned ? creationTime(target) : undefined;
    if (target !== 0n) call("CloseHandle", [target], false);
    if (!assigned) {
      call("CloseHandle", [job], false);
      return undefined;
    }
    if (created !== undefined) {
      try {
        assignDescendants(job, pid, created);
      } catch {}
    }
    let ended = false;
    const stop = (spare: (executable: string) => boolean) => {
      if (ended) return;
      ended = true;
      try {
        terminateJob(job, spare);
      } catch {}
      try {
        call("CloseHandle", [job], false);
      } catch {}
    };
    return { stop, pids: () => (ended ? [] : jobPids(job)) };
  } catch {
    return undefined;
  }
}
