import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32";
// AssignProcessToJobObject needs both rights; GetProcessTimes needs the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows: LimitFlags at 16.
const EXTENDED_LIMIT_SIZE = 144;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x800;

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

const openProcess = (pid: number) =>
  call(
    "OpenProcess",
    [PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
    true,
  ) as bigint;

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

/**
 * Lets a process leave the job when it is created with CREATE_BREAKAWAY_FROM_JOB. Daemons that
 * other threads share, such as one serving a mounted filesystem, ask for that; without the limit
 * Windows refuses, and they end with whichever agent started them first.
 */
const allowBreakaway = (job: bigint) => {
  const { DataType, load } = loadFfi();
  const limits = Buffer.alloc(EXTENDED_LIMIT_SIZE);
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_BREAKAWAY_OK, 16);
  load({
    library: KERNEL32,
    funcName: "SetInformationJobObject",
    retType: DataType.I32,
    paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32],
    paramsValue: [job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.length],
  });
};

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
      const child = openProcess(pid);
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
 * ends background work no tree kill reaches. A process that asks to leave the job stays running.
 * Undefined when the process could not be put in a job.
 */
export interface WindowsKillJob {
  readonly add: (pid: number) => boolean;
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  try {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    allowBreakaway(job);
    let ended = false;
    const add = (root: number) => {
      if (ended) return false;
      const target = openProcess(root);
      if (target === 0n) return false;
      try {
        if (!assign(job, target)) return false;
        const created = creationTime(target);
        if (created !== undefined) {
          try {
            assignDescendants(job, root, created);
          } catch {}
        }
        return true;
      } finally {
        call("CloseHandle", [target], false);
      }
    };
    if (!add(pid)) {
      call("CloseHandle", [job], false);
      return undefined;
    }
    const stop = () => {
      if (ended) return;
      ended = true;
      try {
        call("TerminateJobObject", [job, 1], false);
        call("CloseHandle", [job], false);
      } catch {}
    };
    return { add, stop, pids: () => (ended ? [] : jobPids(job)) };
  } catch {
    return undefined;
  }
}
