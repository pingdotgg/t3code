import * as NodeZlib from "node:zlib";
import { OrchestrationV2TurnItemJson } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const MIN_OUTPUT_BYTES = 4096;
// Bound synchronous codec work per row, including reads of damaged frames.
export const MAX_PAYLOAD_BYTES = 1024 * 1024;

export type StoredTurnItem = {
  readonly payload_json: string;
  readonly output_json_bytes: number | null;
  readonly output_zstd: Uint8Array | null;
};

const params = {
  [NodeZlib.constants.ZSTD_c_compressionLevel]: 1,
  [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
};

export function compressToolOutput(payloadJson: string, source: "new" | "stored") {
  if (payloadJson.length > MAX_PAYLOAD_BYTES) return;
  const payloadBytes = Buffer.byteLength(payloadJson);
  if (payloadBytes < MIN_OUTPUT_BYTES || payloadBytes > MAX_PAYLOAD_BYTES) return;
  try {
    const item: unknown = JSON.parse(payloadJson);
    if (
      !Predicate.isObject(item) ||
      item.output === undefined ||
      "outputZstdBytes" in item ||
      (item.type !== "command_execution" && item.type !== "dynamic_tool") ||
      (item.status !== "completed" && item.status !== "failed")
    )
      return;
    // Leave noncanonical legacy rows alone, including duplicate keys and non-JS numbers.
    if (source === "stored" && JSON.stringify(item) !== payloadJson) return;
    // Attachment cleanup reads recording IDs directly from the stored JSON.
    if (
      typeof item.toolName === "string" &&
      resolveT3McpToolId(item.toolName) === "preview_recording_stop"
    )
      return;
    const { output, ...metadata } = item;
    const json = JSON.stringify(output);
    const bytes = Buffer.byteLength(json);
    if (bytes < MIN_OUTPUT_BYTES) return;
    const compressed = NodeZlib.zstdCompressSync(json, { params });
    if (compressed.length > bytes - 1024) return;
    // Node 22 can return all the bytes even when the frame checksum is truncated.
    return {
      payloadJson: JSON.stringify({ ...metadata, outputZstdBytes: compressed.length }),
      compressed,
      bytes,
    };
  } catch {
    // Keep the original row if compression fails or a legacy payload cannot be parsed.
    return;
  }
}

const decode = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
export function decodeStoredTurnItemSync(row: StoredTurnItem) {
  const item: unknown = JSON.parse(row.payload_json);
  const bytes = row.output_json_bytes;
  if (!Predicate.isObject(item)) throw new Error("Invalid stored turn item");
  if (bytes === null && row.output_zstd === null && !("outputZstdBytes" in item))
    return decode(item);
  if (
    bytes === null ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > MAX_PAYLOAD_BYTES ||
    row.output_zstd === null ||
    item.outputZstdBytes !== row.output_zstd.byteLength ||
    (item.type !== "command_execution" && item.type !== "dynamic_tool") ||
    "output" in item
  )
    throw new Error("Invalid compressed tool output");
  const json = NodeZlib.zstdDecompressSync(row.output_zstd, { maxOutputLength: bytes });
  if (json.length !== bytes) throw new Error("Incorrect tool output size");
  return decode({ ...item, output: JSON.parse(json.toString("utf8")) });
}
