// @effect-diagnostics nodeBuiltinImport:off -- Runs in a standalone Node worker thread talking directly to the Linux Wayland socket.
// @effect-diagnostics globalDate:off -- Standalone worker thread runs outside Effect and tracks poll/transfer deadlines directly.

import * as NodeFS from "node:fs";
import * as NodeWorkerThreads from "node:worker_threads";

import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

import {
  DATA_CONTROL_DEVICE_EVENT_DATA_OFFER,
  DATA_CONTROL_DEVICE_EVENT_FINISHED,
  DATA_CONTROL_MANAGER_INTERFACES,
  DATA_CONTROL_SOURCE_EVENT_CANCELLED,
  DATA_CONTROL_SOURCE_EVENT_SEND,
  WL_CALLBACK_EVENT_DONE,
  WL_DISPLAY_EVENT_DELETE_ID,
  WL_DISPLAY_EVENT_ERROR,
  WL_DISPLAY_ID,
  WL_REGISTRY_EVENT_GLOBAL,
  encodeCreateDataSource,
  encodeDataDeviceSetSelection,
  encodeDataOfferDestroy,
  encodeDataSourceDestroy,
  encodeDataSourceOffer,
  encodeDisplayGetRegistry,
  encodeDisplaySync,
  encodeGetDataDevice,
  encodeRegistryBind,
  parseRegistryGlobal,
  parseWaylandMessages,
  readWaylandString,
} from "./waylandClipboardProtocol.ts";

// Linux x86_64 & aarch64 ABI constants.
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0x80000;
const O_NONBLOCK = 0x800;
const O_CLOEXEC = 0x80000;
const MSG_CTRUNC = 0x8;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x4000;
const MSG_CMSG_CLOEXEC = 0x40000000;
const SOL_SOCKET = 1;
const SCM_RIGHTS = 1;
const POLLIN = 0x1;
const POLLOUT = 0x4;
const POLLERR = 0x8;
const POLLHUP = 0x10;
const F_GETFL = 3;
const F_SETFL = 4;
const EINTR = 4;
const EAGAIN = 11;
const EINVAL = 22;
const ENOSYS = 38;

const MAX_CLIPBOARD_PNG_FILE_BYTES = 256 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 30_000;
const TRANSFER_CHUNK_BYTES = 262_144;

const MSGHDR_OFF = 0;
const IOVEC_OFF = 64;
const OFFSET64_OFF = 80;
const CMSG_OFF = 128;
const CMSG_SIZE = 512;
const RECV_DATA_OFF = 1024;
const RECV_DATA_SIZE = 7168;
const SCRATCH_SIZE = RECV_DATA_OFF + RECV_DATA_SIZE;

export type WaylandClipboardWorkerData = {
  readonly socketPath: string;
};

export type WaylandClipboardCommand =
  | {
      readonly type: "copy-file";
      readonly requestId: number;
      readonly filePath: string;
    }
  | {
      readonly type: "copy-bytes";
      readonly requestId: number;
      readonly png: Uint8Array;
      readonly text?: string;
      readonly html?: string;
    }
  | {
      readonly type: "shutdown";
    };

export type WaylandClipboardWorkerMessage =
  | { readonly type: "ready"; readonly available: true; readonly wakeWriteFd: number }
  | { readonly type: "ready"; readonly available: false; readonly permanent: boolean }
  | { readonly type: "result"; readonly requestId: number; readonly ok: boolean };

interface DataSourceState {
  readonly id: number;
  fileFd: number | null;
  readonly fileSize: bigint;
  readonly buffers: ReadonlyMap<string, Buffer>;
  cancelled: boolean;
  refCount: number;
}

type ActiveTransfer =
  | {
      readonly kind: "file";
      readonly source: DataSourceState;
      readonly targetFd: number;
      readonly srcFd: number;
      offset: bigint;
      remaining: bigint;
      usePread: boolean;
      readonly createdAt: number;
    }
  | {
      readonly kind: "buffer";
      readonly source: DataSourceState;
      readonly targetFd: number;
      readonly buffer: Buffer;
      offset: number;
      readonly createdAt: number;
    };

function postToParent(
  parentPort: NodeWorkerThreads.MessagePort,
  message: WaylandClipboardWorkerMessage,
): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
  parentPort.postMessage(message);
}

interface LinuxLibc {
  socket(domain: number, type: number, protocol: number): number;
  connect(fd: number, addr: Buffer, addrlen: number): number;
  pipe2(fds: Buffer, flags: number): number;
  poll(pollfds: Buffer, nfds: number, timeoutMs: number): number;
  send(fd: number, buf: Buffer, len: number, flags: number): bigint;
  recvmsg(fd: number, msghdrAddr: bigint, flags: number): bigint;
  read(fd: number, buf: Buffer, count: number): bigint;
  write(fd: number, buf: Buffer, count: number): bigint;
  sendfile(outFd: number, inFd: number, offsetAddr: bigint, count: number): bigint;
  fcntl(fd: number, cmd: number, arg: number): number;
  close(fd: number): number;
  calloc(count: number, size: number): bigint;
  free(addr: bigint): void;
  copyToNative(destAddr: bigint, src: Buffer, len: number): void;
  copyFromNative(dest: Buffer, srcAddr: bigint, len: number): void;
  errno(): number;
}

async function loadLinuxLibc(): Promise<LinuxLibc> {
  const { DataType, load, open } = await import("ffi-rs");
  const library = "t3-linux-wayland-clipboard-libc";
  open({ library, path: "libc.so.6" });
  const errnoBuf = Buffer.allocUnsafe(4);

  const copyFromNative = (dest: Buffer, srcAddr: bigint, len: number): void => {
    load({
      library,
      funcName: "memcpy",
      retType: DataType.BigInt,
      paramsType: [DataType.U8Array, DataType.BigInt, DataType.BigInt],
      paramsValue: [dest, srcAddr, BigInt(len)],
    });
  };

  return {
    socket: (domain, type, protocol) =>
      load({
        library,
        funcName: "socket",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.I32, DataType.I32],
        paramsValue: [domain, type, protocol],
      }),
    connect: (fd, addr, addrlen) =>
      load({
        library,
        funcName: "connect",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.U8Array, DataType.I32],
        paramsValue: [fd, addr, addrlen],
      }),
    pipe2: (fds, flags) =>
      load({
        library,
        funcName: "pipe2",
        retType: DataType.I32,
        paramsType: [DataType.U8Array, DataType.I32],
        paramsValue: [fds, flags],
      }),
    poll: (pollfds, nfds, timeoutMs) =>
      load({
        library,
        funcName: "poll",
        retType: DataType.I32,
        paramsType: [DataType.U8Array, DataType.BigInt, DataType.I32],
        paramsValue: [pollfds, BigInt(nfds), timeoutMs],
      }),
    send: (fd, buf, len, flags) =>
      load({
        library,
        funcName: "send",
        retType: DataType.BigInt,
        paramsType: [DataType.I32, DataType.U8Array, DataType.BigInt, DataType.I32],
        paramsValue: [fd, buf, BigInt(len), flags],
      }).valueOf(),
    recvmsg: (fd, msghdrAddr, flags) =>
      load({
        library,
        funcName: "recvmsg",
        retType: DataType.BigInt,
        paramsType: [DataType.I32, DataType.BigInt, DataType.I32],
        paramsValue: [fd, msghdrAddr, flags],
      }).valueOf(),
    read: (fd, buf, count) =>
      load({
        library,
        funcName: "read",
        retType: DataType.BigInt,
        paramsType: [DataType.I32, DataType.U8Array, DataType.BigInt],
        paramsValue: [fd, buf, BigInt(count)],
      }).valueOf(),
    write: (fd, buf, count) =>
      load({
        library,
        funcName: "write",
        retType: DataType.BigInt,
        paramsType: [DataType.I32, DataType.U8Array, DataType.BigInt],
        paramsValue: [fd, buf, BigInt(count)],
      }).valueOf(),
    sendfile: (outFd, inFd, offsetAddr, count) =>
      load({
        library,
        funcName: "sendfile",
        retType: DataType.BigInt,
        paramsType: [DataType.I32, DataType.I32, DataType.BigInt, DataType.BigInt],
        paramsValue: [outFd, inFd, offsetAddr, BigInt(count)],
      }).valueOf(),
    fcntl: (fd, cmd, arg) =>
      load({
        library,
        funcName: "fcntl",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.I32, DataType.I32],
        paramsValue: [fd, cmd, arg],
      }),
    close: (fd) =>
      load({
        library,
        funcName: "close",
        retType: DataType.I32,
        paramsType: [DataType.I32],
        paramsValue: [fd],
      }),
    calloc: (count, size) =>
      load({
        library,
        funcName: "calloc",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt, DataType.BigInt],
        paramsValue: [BigInt(count), BigInt(size)],
      }).valueOf(),
    free: (addr) => {
      load({
        library,
        funcName: "free",
        retType: DataType.Void,
        paramsType: [DataType.BigInt],
        paramsValue: [addr],
      });
    },
    copyToNative: (destAddr, src, len) => {
      load({
        library,
        funcName: "memcpy",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt, DataType.U8Array, DataType.BigInt],
        paramsValue: [destAddr, src, BigInt(len)],
      });
    },
    copyFromNative,
    errno: () => {
      const ptr = load({
        library,
        funcName: "__errno_location",
        retType: DataType.BigInt,
        paramsType: [],
        paramsValue: [],
      }).valueOf();
      copyFromNative(errnoBuf, ptr, 4);
      return errnoBuf.readInt32LE(0);
    },
  };
}

function connectWaylandSocket(libc: LinuxLibc, socketPath: string): number {
  const pathBytes = Buffer.from(socketPath, "utf8");
  if (pathBytes.byteLength === 0 || pathBytes.byteLength >= 108) {
    return -1;
  }
  const fd = libc.socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  const addr = Buffer.alloc(110);
  addr.writeUInt16LE(AF_UNIX, 0);
  pathBytes.copy(addr, 2);
  const rc = libc.connect(fd, addr, 2 + pathBytes.byteLength + 1);
  if (rc !== 0) {
    libc.close(fd);
    return -1;
  }
  const flags = libc.fcntl(fd, F_GETFL, 0);
  if (flags < 0 || libc.fcntl(fd, F_SETFL, flags | O_NONBLOCK) !== 0) {
    libc.close(fd);
    return -1;
  }
  return fd;
}

async function start(): Promise<void> {
  const parentPort = NodeWorkerThreads.parentPort;
  const workerData = NodeWorkerThreads.workerData as WaylandClipboardWorkerData | undefined;
  if (!parentPort || !workerData?.socketPath) return;

  let libc: LinuxLibc;
  try {
    libc = await loadLinuxLibc();
  } catch {
    postToParent(parentPort, { type: "ready", available: false, permanent: true });
    return;
  }

  const wlFd = connectWaylandSocket(libc, workerData.socketPath);
  if (wlFd < 0) {
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }

  const scratchAddr = libc.calloc(1, SCRATCH_SIZE);
  if (scratchAddr === 0n) {
    libc.close(wlFd);
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }

  const pipeFds = Buffer.alloc(8);
  if (libc.pipe2(pipeFds, O_CLOEXEC | O_NONBLOCK) !== 0) {
    libc.free(scratchAddr);
    libc.close(wlFd);
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }
  const wakeReadFd = pipeFds.readInt32LE(0);
  const wakeWriteFd = pipeFds.readInt32LE(4);

  const msghdrAddr = scratchAddr + BigInt(MSGHDR_OFF);
  const iovecAddr = scratchAddr + BigInt(IOVEC_OFF);
  const offset64Addr = scratchAddr + BigInt(OFFSET64_OFF);
  const cmsgAddr = scratchAddr + BigInt(CMSG_OFF);
  const recvDataAddr = scratchAddr + BigInt(RECV_DATA_OFF);

  const msghdrTemplate = Buffer.alloc(56);
  msghdrTemplate.writeBigUInt64LE(iovecAddr, 16);
  msghdrTemplate.writeBigUInt64LE(1n, 24);
  msghdrTemplate.writeBigUInt64LE(cmsgAddr, 32);
  msghdrTemplate.writeBigUInt64LE(BigInt(CMSG_SIZE), 40);

  const iovecTemplate = Buffer.alloc(16);
  iovecTemplate.writeBigUInt64LE(recvDataAddr, 0);
  iovecTemplate.writeBigUInt64LE(BigInt(RECV_DATA_SIZE), 8);
  libc.copyToNative(iovecAddr, iovecTemplate, 16);

  const msghdrOut = Buffer.allocUnsafe(56);
  const cmsgOut = Buffer.allocUnsafe(CMSG_SIZE);
  const recvChunk = Buffer.allocUnsafe(RECV_DATA_SIZE);
  const wakeDrainBuf = Buffer.allocUnsafe(64);
  const offset64Buf = Buffer.allocUnsafe(8);
  const writeChunkBuf = Buffer.allocUnsafe(TRANSFER_CHUNK_BYTES);
  const singlePollBuf = Buffer.alloc(8);

  let nextClientId = 2;
  const freeIds: number[] = [];
  const allocId = (): number => freeIds.pop() ?? nextClientId++;

  let recvRemainder: Buffer = Buffer.alloc(0);
  const receivedFds: number[] = [];
  const sources = new Map<number, DataSourceState>();
  const cancelledSourceIds = new Set<number>();
  const activeTransfers: ActiveTransfer[] = [];
  const pendingSyncs = new Map<number, number>();
  let fatalError = false;
  let shuttingDown = false;

  const sendAllWayland = (buf: Buffer): boolean => {
    let offset = 0;
    while (offset < buf.byteLength) {
      const slice = offset === 0 ? buf : Buffer.from(buf.subarray(offset));
      const sent = libc.send(wlFd, slice, slice.byteLength, MSG_NOSIGNAL);
      if (sent > 0n) {
        offset += Number(sent);
        continue;
      }
      const err = libc.errno();
      if (err === EINTR) continue;
      if (err === EAGAIN) {
        singlePollBuf.writeInt32LE(wlFd, 0);
        singlePollBuf.writeInt16LE(POLLOUT, 4);
        singlePollBuf.writeInt16LE(0, 6);
        const rc = libc.poll(singlePollBuf, 1, 2_000);
        if (rc <= 0) return false;
        continue;
      }
      return false;
    }
    return true;
  };

  const releaseSourceIfUnused = (source: DataSourceState): void => {
    if (!source.cancelled || source.refCount > 0) return;
    if (source.fileFd !== null) {
      try {
        NodeFS.closeSync(source.fileFd);
      } catch {}
      source.fileFd = null;
    }
    if (sources.get(source.id) === source) {
      sources.delete(source.id);
    }
  };

  const closeTransfer = (index: number): void => {
    const transfer = activeTransfers[index];
    if (!transfer) return;
    libc.close(transfer.targetFd);
    transfer.source.refCount = Math.max(0, transfer.source.refCount - 1);
    releaseSourceIfUnused(transfer.source);
    activeTransfers.splice(index, 1);
  };

  const makeNonBlocking = (fd: number): boolean => {
    const flags = libc.fcntl(fd, F_GETFL, 0);
    if (flags < 0) return false;
    return libc.fcntl(fd, F_SETFL, flags | O_NONBLOCK) === 0;
  };

  const drainWaylandIncoming = (
    onMessage: (objectId: number, opcode: number, payload: Buffer) => void,
  ): boolean => {
    while (true) {
      libc.copyToNative(msghdrAddr, msghdrTemplate, 56);
      const n = libc.recvmsg(wlFd, msghdrAddr, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
      if (n < 0n) {
        const err = libc.errno();
        if (err === EINTR) continue;
        if (err === EAGAIN) return true;
        return false;
      }
      if (n === 0n) {
        return false;
      }

      libc.copyFromNative(msghdrOut, msghdrAddr, 56);
      const msgFlags = msghdrOut.readInt32LE(48);
      const controlLen = Number(msghdrOut.readBigUInt64LE(40));
      if (controlLen > 0) {
        const boundedControlLen = Math.min(controlLen, CMSG_SIZE);
        libc.copyFromNative(cmsgOut, cmsgAddr, boundedControlLen);
        let cmsgOff = 0;
        while (cmsgOff + 16 <= boundedControlLen) {
          const cmsgLen = Number(cmsgOut.readBigUInt64LE(cmsgOff));
          if (cmsgLen < 16 || cmsgOff + cmsgLen > boundedControlLen) break;
          const level = cmsgOut.readInt32LE(cmsgOff + 8);
          const type = cmsgOut.readInt32LE(cmsgOff + 12);
          if (level === SOL_SOCKET && type === SCM_RIGHTS) {
            for (let fdOff = cmsgOff + 16; fdOff + 4 <= cmsgOff + cmsgLen; fdOff += 4) {
              receivedFds.push(cmsgOut.readInt32LE(fdOff));
            }
          }
          cmsgOff += (cmsgLen + 7) & ~7;
        }
      }
      if ((msgFlags & MSG_CTRUNC) !== 0) {
        return false;
      }

      const byteCount = Number(n);
      libc.copyFromNative(recvChunk, recvDataAddr, byteCount);
      const incoming = Buffer.from(recvChunk.subarray(0, byteCount));
      const combined =
        recvRemainder.byteLength > 0 ? Buffer.concat([recvRemainder, incoming]) : incoming;
      let parsed: ReturnType<typeof parseWaylandMessages>;
      try {
        parsed = parseWaylandMessages(combined);
      } catch {
        return false;
      }
      recvRemainder = parsed.remainder;
      for (const message of parsed.messages) {
        onMessage(message.objectId, message.opcode, message.payload);
      }
    }
  };

  const cleanup = (closeWakeWriteFd: boolean): void => {
    for (let i = activeTransfers.length - 1; i >= 0; i--) {
      closeTransfer(i);
    }
    for (const source of sources.values()) {
      source.cancelled = true;
      source.refCount = 0;
      releaseSourceIfUnused(source);
    }
    while (receivedFds.length > 0) {
      const fd = receivedFds.pop()!;
      libc.close(fd);
    }
    for (const requestId of pendingSyncs.values()) {
      postToParent(parentPort, { type: "result", requestId, ok: false });
    }
    pendingSyncs.clear();
    libc.close(wakeReadFd);
    if (closeWakeWriteFd) {
      libc.close(wakeWriteFd);
    }
    libc.close(wlFd);
    libc.free(scratchAddr);
  };

  // Phase 1: Discover wl_seat and ext_data_control_manager_v1 / zwlr_data_control_manager_v1.
  const discovered: {
    seat: { readonly name: number; readonly version: number } | null;
    manager: {
      readonly name: number;
      readonly interfaceName: string;
      readonly version: number;
    } | null;
  } = { seat: null, manager: null };

  const registryId = allocId();
  const initCallbackId = allocId();
  if (
    !sendAllWayland(
      Buffer.concat([encodeDisplayGetRegistry(registryId), encodeDisplaySync(initCallbackId)]),
    )
  ) {
    cleanup(true);
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }

  let initDone = false;
  const initDeadline = Date.now() + 2_000;
  while (true) {
    if (initDone || fatalError) break;
    const remainingMs = initDeadline - Date.now();
    if (remainingMs <= 0) break;
    singlePollBuf.writeInt32LE(wlFd, 0);
    singlePollBuf.writeInt16LE(POLLIN, 4);
    singlePollBuf.writeInt16LE(0, 6);
    const rc = libc.poll(singlePollBuf, 1, remainingMs);
    if (rc < 0) {
      if (libc.errno() === EINTR) continue;
      fatalError = true;
      break;
    }
    if (rc === 0) break;
    const ok = drainWaylandIncoming((objectId, opcode, payload) => {
      if (objectId === WL_DISPLAY_ID && opcode === WL_DISPLAY_EVENT_ERROR) {
        fatalError = true;
      } else if (objectId === WL_DISPLAY_ID && opcode === WL_DISPLAY_EVENT_DELETE_ID) {
        if (payload.byteLength >= 4) freeIds.push(payload.readUInt32LE(0));
      } else if (objectId === registryId && opcode === WL_REGISTRY_EVENT_GLOBAL) {
        const global = parseRegistryGlobal(payload);
        if (!global) return;
        if (global.interfaceName === "wl_seat" && !discovered.seat) {
          discovered.seat = { name: global.name, version: Math.min(global.version, 1) };
        } else if (
          (DATA_CONTROL_MANAGER_INTERFACES as readonly string[]).includes(global.interfaceName)
        ) {
          // Prefer standardized ext_data_control_manager_v1 over zwlr_data_control_manager_v1.
          if (!discovered.manager || global.interfaceName === "ext_data_control_manager_v1") {
            discovered.manager = {
              name: global.name,
              interfaceName: global.interfaceName,
              version: Math.min(global.version, 1),
            };
          }
        }
      } else if (objectId === initCallbackId && opcode === WL_CALLBACK_EVENT_DONE) {
        initDone = true;
      }
    });
    if (!ok) {
      fatalError = true;
      break;
    }
  }

  const seatGlobal = discovered.seat;
  const managerGlobal = discovered.manager;
  if (!initDone || fatalError || !seatGlobal || !managerGlobal) {
    // Only latch permanent unavailability when registry discovery completed without data-control.
    const permanent = initDone && !fatalError && (!seatGlobal || !managerGlobal);
    cleanup(true);
    postToParent(parentPort, { type: "ready", available: false, permanent });
    return;
  }

  // Phase 2: Bind seat + data-control manager + create data device and sync.
  const seatId = allocId();
  const managerId = allocId();
  const deviceId = allocId();
  const bindCallbackId = allocId();
  if (
    !sendAllWayland(
      Buffer.concat([
        encodeRegistryBind(registryId, seatGlobal.name, "wl_seat", seatGlobal.version, seatId),
        encodeRegistryBind(
          registryId,
          managerGlobal.name,
          managerGlobal.interfaceName,
          managerGlobal.version,
          managerId,
        ),
        encodeGetDataDevice(managerId, deviceId, seatId),
        encodeDisplaySync(bindCallbackId),
      ]),
    )
  ) {
    cleanup(true);
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }

  const handleRuntimeWaylandEvent = (objectId: number, opcode: number, payload: Buffer): void => {
    if (objectId === WL_DISPLAY_ID) {
      if (opcode === WL_DISPLAY_EVENT_ERROR) {
        fatalError = true;
      } else if (opcode === WL_DISPLAY_EVENT_DELETE_ID && payload.byteLength >= 4) {
        const deletedId = payload.readUInt32LE(0);
        cancelledSourceIds.delete(deletedId);
        freeIds.push(deletedId);
      }
      return;
    }

    if (objectId === deviceId) {
      if (opcode === DATA_CONTROL_DEVICE_EVENT_DATA_OFFER && payload.byteLength >= 4) {
        // Immediately destroy incoming server-created offers so we never leak Wayland objects.
        const offerId = payload.readUInt32LE(0);
        if (!sendAllWayland(encodeDataOfferDestroy(offerId))) {
          fatalError = true;
        }
      } else if (opcode === DATA_CONTROL_DEVICE_EVENT_FINISHED) {
        fatalError = true;
      }
      return;
    }

    const syncRequestId = pendingSyncs.get(objectId);
    if (syncRequestId !== undefined && opcode === WL_CALLBACK_EVENT_DONE) {
      pendingSyncs.delete(objectId);
      postToParent(parentPort, { type: "result", requestId: syncRequestId, ok: true });
      return;
    }

    const source = sources.get(objectId);
    if (!source) {
      // Only consume a queued fd for our own recently cancelled data_source; unrelated objects
      // (such as server-created data_offer.offer events) share opcode 0 without carrying an fd.
      if (opcode === DATA_CONTROL_SOURCE_EVENT_SEND && cancelledSourceIds.has(objectId)) {
        const fd = receivedFds.shift();
        if (fd !== undefined) libc.close(fd);
      }
      return;
    }

    if (opcode === DATA_CONTROL_SOURCE_EVENT_CANCELLED) {
      source.cancelled = true;
      sources.delete(source.id);
      cancelledSourceIds.add(source.id);
      void sendAllWayland(encodeDataSourceDestroy(source.id));
      releaseSourceIfUnused(source);
      return;
    }

    if (opcode === DATA_CONTROL_SOURCE_EVENT_SEND) {
      const targetFd = receivedFds.shift();
      if (targetFd === undefined) return;
      const mimeParsed = readWaylandString(payload, 0);
      const mimeType = mimeParsed?.value ?? "";
      if (mimeType === "image/png" && source.fileFd !== null) {
        if (!makeNonBlocking(targetFd)) {
          libc.close(targetFd);
          return;
        }
        source.refCount += 1;
        activeTransfers.push({
          kind: "file",
          source,
          targetFd,
          srcFd: source.fileFd,
          offset: 0n,
          remaining: source.fileSize,
          usePread: false,
          createdAt: Date.now(),
        });
        return;
      }
      const buffer = source.buffers.get(mimeType);
      if (buffer) {
        if (!makeNonBlocking(targetFd)) {
          libc.close(targetFd);
          return;
        }
        source.refCount += 1;
        activeTransfers.push({
          kind: "buffer",
          source,
          targetFd,
          buffer,
          offset: 0,
          createdAt: Date.now(),
        });
        return;
      }
      libc.close(targetFd);
    }
  };

  let bindDone = false;
  const bindDeadline = Date.now() + 2_000;
  while (true) {
    if (bindDone || fatalError) break;
    const remainingMs = bindDeadline - Date.now();
    if (remainingMs <= 0) break;
    singlePollBuf.writeInt32LE(wlFd, 0);
    singlePollBuf.writeInt16LE(POLLIN, 4);
    singlePollBuf.writeInt16LE(0, 6);
    const rc = libc.poll(singlePollBuf, 1, remainingMs);
    if (rc < 0) {
      if (libc.errno() === EINTR) continue;
      fatalError = true;
      break;
    }
    if (rc === 0) break;
    const ok = drainWaylandIncoming((objectId, opcode, payload) => {
      if (objectId === bindCallbackId && opcode === WL_CALLBACK_EVENT_DONE) {
        bindDone = true;
      } else {
        handleRuntimeWaylandEvent(objectId, opcode, payload);
      }
    });
    if (!ok) {
      fatalError = true;
      break;
    }
  }

  if (!bindDone || fatalError) {
    cleanup(true);
    postToParent(parentPort, { type: "ready", available: false, permanent: false });
    return;
  }

  // Hand wakeWriteFd ownership to the parent thread; parent closes wakeWriteFd on shutdown.
  postToParent(parentPort, { type: "ready", available: true, wakeWriteFd });

  const handleCommand = (command: WaylandClipboardCommand): void => {
    if (command.type === "shutdown") {
      shuttingDown = true;
      return;
    }

    if (command.type === "copy-file") {
      let fd = -1;
      try {
        fd = NodeFS.openSync(
          command.filePath,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
        );
        const stat = NodeFS.fstatSync(fd);
        if (!stat.isFile() || stat.size < 8 || stat.size > MAX_CLIPBOARD_PNG_FILE_BYTES) {
          NodeFS.closeSync(fd);
          postToParent(parentPort, { type: "result", requestId: command.requestId, ok: false });
          return;
        }
        const header = Buffer.allocUnsafe(8);
        const bytesRead = NodeFS.readSync(fd, header, 0, 8, 0);
        if (bytesRead < 8 || imageMimeTypeFromBytes(header) !== "image/png") {
          NodeFS.closeSync(fd);
          postToParent(parentPort, { type: "result", requestId: command.requestId, ok: false });
          return;
        }
        const sourceId = allocId();
        const callbackId = allocId();
        const source: DataSourceState = {
          id: sourceId,
          fileFd: fd,
          fileSize: BigInt(stat.size),
          buffers: new Map(),
          cancelled: false,
          refCount: 0,
        };
        sources.set(sourceId, source);
        pendingSyncs.set(callbackId, command.requestId);
        const batch = Buffer.concat([
          encodeCreateDataSource(managerId, sourceId),
          encodeDataSourceOffer(sourceId, "image/png"),
          encodeDataDeviceSetSelection(deviceId, sourceId),
          encodeDisplaySync(callbackId),
        ]);
        if (!sendAllWayland(batch)) {
          pendingSyncs.delete(callbackId);
          source.cancelled = true;
          releaseSourceIfUnused(source);
          fatalError = true;
          postToParent(parentPort, { type: "result", requestId: command.requestId, ok: false });
        }
      } catch {
        if (fd >= 0) {
          try {
            NodeFS.closeSync(fd);
          } catch {}
        }
        postToParent(parentPort, { type: "result", requestId: command.requestId, ok: false });
      }
      return;
    }

    // copy-bytes (PNG + optional text/html)
    const pngBuffer = Buffer.from(
      command.png.buffer,
      command.png.byteOffset,
      command.png.byteLength,
    );
    const buffers = new Map<string, Buffer>([["image/png", pngBuffer]]);
    const mimes = ["image/png"];
    if (command.text !== undefined) {
      const textBuf = Buffer.from(command.text, "utf8");
      for (const mime of ["text/plain;charset=utf-8", "text/plain", "UTF8_STRING"]) {
        buffers.set(mime, textBuf);
        mimes.push(mime);
      }
    }
    if (command.html !== undefined) {
      buffers.set("text/html", Buffer.from(command.html, "utf8"));
      mimes.push("text/html");
    }

    const sourceId = allocId();
    const callbackId = allocId();
    const source: DataSourceState = {
      id: sourceId,
      fileFd: null,
      fileSize: 0n,
      buffers,
      cancelled: false,
      refCount: 0,
    };
    sources.set(sourceId, source);
    pendingSyncs.set(callbackId, command.requestId);
    const batch = Buffer.concat([
      encodeCreateDataSource(managerId, sourceId),
      ...mimes.map((mime) => encodeDataSourceOffer(sourceId, mime)),
      encodeDataDeviceSetSelection(deviceId, sourceId),
      encodeDisplaySync(callbackId),
    ]);
    if (!sendAllWayland(batch)) {
      pendingSyncs.delete(callbackId);
      sources.delete(sourceId);
      fatalError = true;
      postToParent(parentPort, { type: "result", requestId: command.requestId, ok: false });
    }
  };

  const pumpTransfer = (index: number): void => {
    const transfer = activeTransfers[index];
    if (!transfer) return;

    if (transfer.kind === "file") {
      while (transfer.remaining > 0n) {
        const chunkLen = Number(
          transfer.remaining < BigInt(TRANSFER_CHUNK_BYTES)
            ? transfer.remaining
            : BigInt(TRANSFER_CHUNK_BYTES),
        );
        if (!transfer.usePread) {
          offset64Buf.writeBigInt64LE(transfer.offset, 0);
          libc.copyToNative(offset64Addr, offset64Buf, 8);
          const sent = libc.sendfile(transfer.targetFd, transfer.srcFd, offset64Addr, chunkLen);
          if (sent > 0n) {
            transfer.offset += sent;
            transfer.remaining -= sent;
            continue;
          }
          if (sent === 0n) {
            closeTransfer(index);
            return;
          }
          const err = libc.errno();
          if (err === EINTR) continue;
          if (err === EAGAIN) return;
          if (err === EINVAL || err === ENOSYS) {
            transfer.usePread = true;
            continue;
          }
          closeTransfer(index);
          return;
        }
        // Fallback for filesystems where sendfile() is unsupported (e.g. certain FUSE mounts).
        let bytesRead: number;
        try {
          bytesRead = NodeFS.readSync(
            transfer.srcFd,
            writeChunkBuf,
            0,
            chunkLen,
            Number(transfer.offset),
          );
        } catch {
          closeTransfer(index);
          return;
        }
        if (bytesRead <= 0) {
          closeTransfer(index);
          return;
        }
        const sent = libc.write(transfer.targetFd, writeChunkBuf, bytesRead);
        if (sent > 0n) {
          transfer.offset += sent;
          transfer.remaining -= sent;
          continue;
        }
        const err = libc.errno();
        if (err === EINTR) continue;
        if (err === EAGAIN) return;
        closeTransfer(index);
        return;
      }
      closeTransfer(index);
      return;
    }

    // In-memory buffer transfer
    while (transfer.offset < transfer.buffer.byteLength) {
      const chunkLen = Math.min(TRANSFER_CHUNK_BYTES, transfer.buffer.byteLength - transfer.offset);
      transfer.buffer.copy(writeChunkBuf, 0, transfer.offset, transfer.offset + chunkLen);
      const sent = libc.write(transfer.targetFd, writeChunkBuf, chunkLen);
      if (sent > 0n) {
        transfer.offset += Number(sent);
        continue;
      }
      const err = libc.errno();
      if (err === EINTR) continue;
      if (err === EAGAIN) return;
      closeTransfer(index);
      return;
    }
    closeTransfer(index);
  };

  // Phase 3: Main single-threaded poll() event loop (0% CPU when idle).
  let pollBuf = Buffer.alloc(64);
  while (!fatalError && !shuttingDown) {
    const nfds = 2 + activeTransfers.length;
    if (pollBuf.byteLength < nfds * 8) {
      pollBuf = Buffer.alloc(nfds * 8 * 2);
    }
    pollBuf.writeInt32LE(wlFd, 0);
    pollBuf.writeInt16LE(POLLIN, 4);
    pollBuf.writeInt16LE(0, 6);

    pollBuf.writeInt32LE(wakeReadFd, 8);
    pollBuf.writeInt16LE(POLLIN, 12);
    pollBuf.writeInt16LE(0, 14);

    for (let i = 0; i < activeTransfers.length; i++) {
      const off = (2 + i) * 8;
      pollBuf.writeInt32LE(activeTransfers[i]!.targetFd, off);
      pollBuf.writeInt16LE(POLLOUT, off + 4);
      pollBuf.writeInt16LE(0, off + 6);
    }

    const timeoutMs = activeTransfers.length > 0 ? 1_000 : -1;
    const rc = libc.poll(pollBuf, nfds, timeoutMs);
    if (rc < 0) {
      if (libc.errno() === EINTR) continue;
      fatalError = true;
      break;
    }

    // 1. Drain commands from Electron main thread first for lowest copy latency.
    const wakeRevents = pollBuf.readInt16LE(14);
    if ((wakeRevents & POLLIN) !== 0) {
      while (libc.read(wakeReadFd, wakeDrainBuf, wakeDrainBuf.byteLength) > 0n) {
        // Drain all wakeup pings.
      }
      while (true) {
        if (shuttingDown || fatalError) break;
        const queued = NodeWorkerThreads.receiveMessageOnPort(parentPort);
        if (!queued) break;
        handleCommand(queued.message as WaylandClipboardCommand);
      }
    } else if ((wakeRevents & (POLLERR | POLLHUP)) !== 0) {
      shuttingDown = true;
      break;
    }

    if (shuttingDown || fatalError) break;

    // 2. Drain incoming Wayland events (sync completions, send requests, cancellations).
    const wlRevents = pollBuf.readInt16LE(6);
    if ((wlRevents & (POLLIN | POLLERR | POLLHUP)) !== 0) {
      if (!drainWaylandIncoming(handleRuntimeWaylandEvent)) {
        fatalError = true;
        break;
      }
    }

    // 3. Pump active non-blocking paste transfers (iterate backwards for safe splice).
    const now = Date.now();
    const polledTransferCount = nfds - 2;
    for (let i = activeTransfers.length - 1; i >= 0; i--) {
      const transfer = activeTransfers[i]!;
      const revents = i < polledTransferCount ? pollBuf.readInt16LE((2 + i) * 8 + 6) : POLLOUT;
      if ((revents & (POLLERR | POLLHUP)) !== 0 || now - transfer.createdAt > TRANSFER_TIMEOUT_MS) {
        closeTransfer(i);
        continue;
      }
      if ((revents & POLLOUT) !== 0) {
        pumpTransfer(i);
      }
    }
  }

  cleanup(false);
}

void start();
