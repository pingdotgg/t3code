// Pure Wayland wire protocol codec for wl_display, wl_registry, wl_callback,
// and ext_data_control_v1 / zwlr_data_control_unstable_v1 (identical opcodes).

export const WL_DISPLAY_ID = 1;

export const WL_DISPLAY_OP_SYNC = 0;
export const WL_DISPLAY_OP_GET_REGISTRY = 1;
export const WL_DISPLAY_EVENT_ERROR = 0;
export const WL_DISPLAY_EVENT_DELETE_ID = 1;

const WL_REGISTRY_OP_BIND = 0;
export const WL_REGISTRY_EVENT_GLOBAL = 0;

export const WL_CALLBACK_EVENT_DONE = 0;

export const DATA_CONTROL_MANAGER_INTERFACES = [
  "ext_data_control_manager_v1",
  "zwlr_data_control_manager_v1",
] as const;

export const DATA_CONTROL_MANAGER_OP_CREATE_DATA_SOURCE = 0;
const DATA_CONTROL_MANAGER_OP_GET_DATA_DEVICE = 1;

export const DATA_CONTROL_DEVICE_OP_SET_SELECTION = 0;
export const DATA_CONTROL_DEVICE_EVENT_DATA_OFFER = 0;
export const DATA_CONTROL_DEVICE_EVENT_FINISHED = 2;

export const DATA_CONTROL_SOURCE_OP_OFFER = 0;
const DATA_CONTROL_SOURCE_OP_DESTROY = 1;
export const DATA_CONTROL_SOURCE_EVENT_SEND = 0;
export const DATA_CONTROL_SOURCE_EVENT_CANCELLED = 1;

const DATA_CONTROL_OFFER_OP_DESTROY = 1;

function align4(length: number): number {
  return (length + 3) & ~3;
}

function encodeStringArg(value: string): Buffer {
  const utf8 = Buffer.from(value, "utf8");
  const lenWithNul = utf8.byteLength + 1;
  const padded = align4(lenWithNul);
  const out = Buffer.alloc(4 + padded);
  out.writeUInt32LE(lenWithNul, 0);
  utf8.copy(out, 4);
  return out;
}

function encodeMessage(objectId: number, opcode: number, bodyWords: readonly number[]): Buffer {
  const size = 8 + bodyWords.length * 4;
  const buf = Buffer.allocUnsafe(size);
  buf.writeUInt32LE(objectId, 0);
  buf.writeUInt32LE(((size & 0xffff) << 16) | (opcode & 0xffff), 4);
  for (let i = 0; i < bodyWords.length; i++) {
    buf.writeUInt32LE(bodyWords[i]! >>> 0, 8 + i * 4);
  }
  return buf;
}

function encodeMessageWithBody(objectId: number, opcode: number, body: Buffer): Buffer {
  const size = 8 + body.byteLength;
  const buf = Buffer.allocUnsafe(size);
  buf.writeUInt32LE(objectId, 0);
  buf.writeUInt32LE(((size & 0xffff) << 16) | (opcode & 0xffff), 4);
  body.copy(buf, 8);
  return buf;
}

export function encodeDisplaySync(callbackId: number): Buffer {
  return encodeMessage(WL_DISPLAY_ID, WL_DISPLAY_OP_SYNC, [callbackId]);
}

export function encodeDisplayGetRegistry(registryId: number): Buffer {
  return encodeMessage(WL_DISPLAY_ID, WL_DISPLAY_OP_GET_REGISTRY, [registryId]);
}

export function encodeRegistryBind(
  registryId: number,
  globalName: number,
  interfaceName: string,
  version: number,
  newId: number,
): Buffer {
  const ifaceBuf = encodeStringArg(interfaceName);
  const body = Buffer.allocUnsafe(4 + ifaceBuf.byteLength + 8);
  body.writeUInt32LE(globalName >>> 0, 0);
  ifaceBuf.copy(body, 4);
  body.writeUInt32LE(version >>> 0, 4 + ifaceBuf.byteLength);
  body.writeUInt32LE(newId >>> 0, 8 + ifaceBuf.byteLength);
  return encodeMessageWithBody(registryId, WL_REGISTRY_OP_BIND, body);
}

export function encodeCreateDataSource(managerId: number, sourceId: number): Buffer {
  return encodeMessage(managerId, DATA_CONTROL_MANAGER_OP_CREATE_DATA_SOURCE, [sourceId]);
}

export function encodeGetDataDevice(managerId: number, deviceId: number, seatId: number): Buffer {
  return encodeMessage(managerId, DATA_CONTROL_MANAGER_OP_GET_DATA_DEVICE, [deviceId, seatId]);
}

export function encodeDataSourceOffer(sourceId: number, mimeType: string): Buffer {
  return encodeMessageWithBody(sourceId, DATA_CONTROL_SOURCE_OP_OFFER, encodeStringArg(mimeType));
}

export function encodeDataSourceDestroy(sourceId: number): Buffer {
  return encodeMessage(sourceId, DATA_CONTROL_SOURCE_OP_DESTROY, []);
}

export function encodeDataDeviceSetSelection(deviceId: number, sourceId: number): Buffer {
  return encodeMessage(deviceId, DATA_CONTROL_DEVICE_OP_SET_SELECTION, [sourceId]);
}

export function encodeDataOfferDestroy(offerId: number): Buffer {
  return encodeMessage(offerId, DATA_CONTROL_OFFER_OP_DESTROY, []);
}

export interface WaylandRawMessage {
  readonly objectId: number;
  readonly opcode: number;
  readonly payload: Buffer;
}

export function parseWaylandMessages(buffer: Buffer): {
  readonly messages: WaylandRawMessage[];
  readonly remainder: Buffer;
} {
  const messages: WaylandRawMessage[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.byteLength) {
    const objectId = buffer.readUInt32LE(offset);
    const sizeAndOpcode = buffer.readUInt32LE(offset + 4);
    const size = sizeAndOpcode >>> 16;
    const opcode = sizeAndOpcode & 0xffff;
    if (size < 8) {
      throw new Error(`Invalid Wayland message size: ${size}`);
    }
    if (offset + size > buffer.byteLength) {
      break;
    }
    messages.push({
      objectId,
      opcode,
      payload: buffer.subarray(offset + 8, offset + size),
    });
    offset += size;
  }
  const remainder = offset === 0 ? buffer : Buffer.from(buffer.subarray(offset));
  return { messages, remainder };
}

export function readWaylandString(
  payload: Buffer,
  offset: number,
): { readonly value: string; readonly nextOffset: number } | null {
  if (offset + 4 > payload.byteLength) return null;
  const lenWithNul = payload.readUInt32LE(offset);
  if (lenWithNul === 0) {
    return { value: "", nextOffset: offset + 4 };
  }
  const available = payload.byteLength - offset - 4;
  if (lenWithNul > available) return null;
  const padded = align4(lenWithNul);
  if (padded > available) return null;
  const strEnd = offset + 4 + lenWithNul - 1;
  return {
    value: payload.toString("utf8", offset + 4, strEnd),
    nextOffset: offset + 4 + padded,
  };
}

export function parseRegistryGlobal(
  payload: Buffer,
): { readonly name: number; readonly interfaceName: string; readonly version: number } | null {
  if (payload.byteLength < 12) return null;
  const name = payload.readUInt32LE(0);
  const parsed = readWaylandString(payload, 4);
  if (!parsed || parsed.nextOffset + 4 > payload.byteLength) return null;
  const version = payload.readUInt32LE(parsed.nextOffset);
  return { name, interfaceName: parsed.value, version };
}
