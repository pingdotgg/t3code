// oxlint-disable effecttsgo/node-builtin-import -- standalone Node HTTP upload adapter
import * as NodeBuffer from "node:buffer";
import type * as NodeHttp from "node:http";

import { hash } from "./message.ts";

const MAX_BYTES = 10 * 1024 * 1024;
const attachmentKey =
  /^pipeline\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const media = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);
const validateKey = (key: string) => attachmentKey.test(key) && !key.endsWith(".");

export interface AttachmentStore {
  readonly put: (input: {
    readonly key: string;
    readonly bytes: NodeBuffer.Buffer;
    readonly contentType: string;
    readonly headers: { readonly "x-cos-acl": "public-read" };
  }) => Promise<string>;
}

export async function readAttachment(stream: AsyncIterable<unknown>): Promise<NodeBuffer.Buffer> {
  const parts: NodeBuffer.Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    if (!NodeBuffer.Buffer.isBuffer(part)) throw new Error("Invalid attachment data");
    size += part.byteLength;
    if (size > MAX_BYTES) throw new Error("Attachment too large");
    parts.push(part);
  }
  if (size === 0) throw new Error("Empty attachment");
  return NodeBuffer.Buffer.concat(parts, size);
}

export function imageMediaType(bytes: NodeBuffer.Buffer) {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return undefined;
}

export function mirroredImageKey(
  messageId: string,
  imageKey: string,
  name: string,
  contentType: string,
) {
  const id = hash(`${messageId}/${imageKey}`);
  return `pipeline/${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(12, 15)}-8${id.slice(15, 18)}-${id.slice(18, 30)}/${name}.${media.get(contentType)}`;
}

export async function storeAttachment(
  storage: AttachmentStore,
  key: string,
  bytes: NodeBuffer.Buffer,
  contentType: string,
) {
  if (!validateKey(key) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES)
    throw new Error("Invalid attachment");
  return storage.put({ key, bytes, contentType, headers: { "x-cos-acl": "public-read" } });
}

export async function uploadAttachment(
  storage: AttachmentStore,
  request: NodeHttp.IncomingMessage,
  url: URL,
) {
  const key = url.searchParams.get("key");
  if (!key || !validateKey(key) || url.searchParams.size !== 1) return { status: 400 };
  if (Number(request.headers["content-length"]) > MAX_BYTES) return { status: 413 };
  const bytes = await readAttachment(request);
  const contentType = imageMediaType(bytes) ?? "application/octet-stream";
  const publicUrl = await storeAttachment(storage, key, bytes, contentType);
  return { status: 201, body: { key, publicUrl } };
}

export async function cosAttachmentStore(options: {
  readonly secretId: string;
  readonly secretKey: string;
  readonly bucket: string;
  readonly region: string;
  readonly publicBase?: string;
}): Promise<AttachmentStore> {
  const { default: COS } = await import("cos-nodejs-sdk-v5");
  const sdk = new COS({
    SecretId: options.secretId,
    SecretKey: options.secretKey,
    Timeout: 12_000,
  });
  const base = options.publicBase ?? `https://${options.bucket}.cos.${options.region}.myqcloud.com`;
  return {
    put: ({ key, bytes, contentType, headers }) =>
      new Promise((resolve, reject) => {
        sdk.putObject(
          {
            Bucket: options.bucket,
            Region: options.region,
            Key: key,
            Body: bytes,
            ContentType: contentType,
            ACL: headers["x-cos-acl"],
          },
          (error) => {
            if (error) reject(new Error("COS upload failed"));
            else resolve(`${base.replace(/\/$/, "")}/${key}`);
          },
        );
      }),
  };
}
