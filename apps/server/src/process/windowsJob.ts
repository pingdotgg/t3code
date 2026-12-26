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
const TH32CS_SNAPMODULE = 0x8;
// MODULEENTRY32W on 64-bit Windows: szModule, 256 UTF-16 units, at 48.
const MODULE_ENTRY_SIZE = 1080;
const IPHLPAPI = "t3-job-iphlpapi";
const TCP_TABLE_OWNER_PID_CONNECTIONS = 4;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** The kernel, whose SMB client connects to the server of a mapped drive. */
const SYSTEM_PID = 4;
/** Offsets in MIB_TCPROW_OWNER_PID and MIB_TCP6ROW_OWNER_PID. */
const TCP_TABLES = [
  { family: 2, size: 24, localPort: 8, remote: 12, remotePort: 16, pid: 20, loopback: "7f000001" },
  {
    family: 23,
    size: 56,
    localPort: 20,
    remote: 24,
    remotePort: 44,
    pid: 52,
    loopback: "00000000000000000000000000000001",
  },
];

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    loaded.open({ library: IPHLPAPI, path: "iphlpapi.dll" });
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

/** The entries of a toolhelp snapshot, read with `<name>32FirstW` and `<name>32NextW`. */
function* toolhelpEntries(name: "Process" | "Module", flags: number, pid: number, size: number) {
  const snapshot = call("CreateToolhelp32Snapshot", [flags, pid], true) as bigint;
  if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return;
  try {
    let next = `${name}32FirstW`;
    for (;;) {
      const entry = Buffer.alloc(size);
      entry.writeUInt32LE(size, 0);
      const read = callWithBuffers(next, snapshot, [entry])?.[0];
      if (read === undefined) return;
      yield read;
      next = `${name}32NextW`;
    }
  } finally {
    call("CloseHandle", [snapshot], false);
  }
}

const parentByPid = () => {
  const parents = new Map<number, number>();
  for (const entry of toolhelpEntries("Process", TH32CS_SNAPPROCESS, 0, PROCESS_ENTRY_SIZE)) {
    parents.set(entry.readUInt32LE(8), entry.readUInt32LE(32));
  }
  return parents;
};

/** Processes the kernel is connected to over loopback, as it is to the server of a mapped drive. */
const loopbackMountServers = () => {
  const { DataType, load } = loadFfi();
  const servers = new Set<number>();
  for (const table of TCP_TABLES) {
    const size = Buffer.alloc(4);
    let rows = Buffer.alloc(64 * 1024);
    let status = ERROR_INSUFFICIENT_BUFFER;
    for (let attempt = 0; attempt < 4 && status === ERROR_INSUFFICIENT_BUFFER; attempt++) {
      if (attempt > 0) rows = Buffer.alloc(size.readUInt32LE(0) + 4096);
      size.writeUInt32LE(rows.length, 0);
      status = load({
        library: IPHLPAPI,
        funcName: "GetExtendedTcpTable",
        retType: DataType.U32,
        paramsType: [
          DataType.U8Array,
          DataType.U8Array,
          DataType.I32,
          DataType.U32,
          DataType.U32,
          DataType.U32,
        ],
        paramsValue: [rows, size, 0, table.family, TCP_TABLE_OWNER_PID_CONNECTIONS, 0],
      }) as number;
    }
    if (status !== 0) continue;
    const mountPorts = new Set<number>();
    const pidsByPort: Array<readonly [port: number, pid: number]> = [];
    for (let i = 0; i < rows.readUInt32LE(0); i++) {
      const row = rows.subarray(4 + i * table.size, 4 + (i + 1) * table.size);
      const pid = row.readUInt32LE(table.pid);
      const remote = row.toString("hex", table.remote, table.remote + table.loopback.length / 2);
      if (remote !== table.loopback) continue;
      if (pid === SYSTEM_PID) mountPorts.add(row.readUInt16BE(table.remotePort));
      else pidsByPort.push([row.readUInt16BE(table.localPort), pid]);
    }
    for (const [port, pid] of pidsByPort) if (mountPorts.has(port)) servers.add(pid);
  }
  return servers;
};

/** WinFsp is the FUSE of Windows; a filesystem runs in the process that loads its library. */
const usesWinFsp = (pid: number) => {
  for (const entry of toolhelpEntries("Module", TH32CS_SNAPMODULE, pid, MODULE_ENTRY_SIZE)) {
    if (
      entry
        .toString("utf16le", 48, 48 + 512)
        .toLowerCase()
        .startsWith("winfsp-")
    )
      return true;
  }
  return false;
};

/** The processes among `pids` that serve a mounted filesystem, and what those started. */
const mountDaemons = (pids: ReadonlyArray<number>) => {
  const servers = loopbackMountServers();
  const daemons = new Set(pids.filter((pid) => servers.has(pid) || usesWinFsp(pid)));
  if (daemons.size === 0) return daemons;
  const parents = parentByPid();
  // A set visits what is added to it during the walk.
  for (const daemon of daemons) {
    for (const pid of pids) if (parents.get(pid) === daemon) daemons.add(pid);
  }
  return daemons;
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

/** Ends every process in the job but `kept`, including those started meanwhile. */
const terminateOthers = (job: bigint, kept: ReadonlySet<number>) => {
  const seen = new Set(kept);
  for (;;) {
    const pids = jobPids(job).filter((pid) => !seen.has(pid));
    if (pids.length === 0) return;
    for (const pid of pids) {
      seen.add(pid);
      const target = openProcess(pid);
      if (target === 0n) continue;
      call("TerminateProcess", [target, 1], false);
      call("CloseHandle", [target], false);
    }
  }
};

/**
 * Puts a running process and what it has started so far in a new job object. What they start
 * later joins the job and stays in it after its launching shell exits, so ending the job also
 * ends background work no tree kill reaches. Undefined when the process could not be put in a job.
 */
export interface WindowsKillJob {
  readonly add: (pid: number) => boolean;
  /** Ends what the job holds, except daemons of mounted filesystems: other threads can use those. */
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  try {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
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
      let kept: ReadonlySet<number> = new Set();
      try {
        const pids = jobPids(job);
        if (pids.length > 0) kept = mountDaemons(pids);
      } catch {}
      try {
        if (kept.size === 0) call("TerminateJobObject", [job, 1], false);
        else terminateOthers(job, kept);
        call("CloseHandle", [job], false);
      } catch {}
    };
    return { add, stop, pids: () => (ended ? [] : jobPids(job)) };
  } catch {
    return undefined;
  }
}
