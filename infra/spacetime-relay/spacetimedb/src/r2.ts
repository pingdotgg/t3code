// Reads mobile source maps from Cloudflare R2 through its S3 API. A module has no
// R2 binding, so requests are signed with AWS Signature Version 4.
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import { TIMEOUT, type Http } from "./http.ts";

/** The `MOBILE_SOURCEMAPS_R2_READ` setting, as the cloud stack writes it. */
export interface R2Config {
  readonly endpoint: string;
  readonly bucketName: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

const EMPTY_BODY_HASH = bytesToHex(sha256(new Uint8Array()));

// S3 wants RFC 3986 escaping, which `encodeURIComponent` leaves undone for !'()*.
const escape = (part: string) =>
  encodeURIComponent(part).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The headers that sign a request with no body and no query, from its lower-cased headers. */
export function signV4(input: {
  readonly method: string;
  readonly host: string;
  /** Already escaped. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly region: string;
  readonly service: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** `YYYYMMDDTHHMMSSZ`. */
  readonly amzDate: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.host,
    "x-amz-content-sha256": EMPTY_BODY_HASH,
    "x-amz-date": input.amzDate,
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method,
    input.path,
    "",
    ...names.map((name) => `${name}:${headers[name]!.trim()}`),
    "",
    signedHeaders,
    EMPTY_BODY_HASH,
  ].join("\n");
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    input.amzDate,
    scope,
    bytesToHex(sha256(utf8ToBytes(canonicalRequest))),
  ].join("\n");
  let key = utf8ToBytes(`AWS4${input.secretAccessKey}`);
  for (const part of [date, input.region, input.service, "aws4_request"]) {
    key = hmac(sha256, key, utf8ToBytes(part));
  }
  const signature = bytesToHex(hmac(sha256, key, utf8ToBytes(stringToSign)));
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

const amzDate = (nowMs: number) =>
  new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");

/** The object's text, or null when the bucket has no such key. Throws when R2 can't be read. */
export function getObject(http: Http, config: R2Config, key: string, nowMs: number) {
  const host = config.endpoint.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const path = `/${escape(config.bucketName)}/${key.split("/").map(escape).join("/")}`;
  const headers = signV4({
    method: "GET",
    host,
    path,
    headers: {},
    region: "auto",
    service: "s3",
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    amzDate: amzDate(nowMs),
  });
  const { host: _host, ...sent } = headers;
  const response = http.fetch(`${config.endpoint.replace(/\/+$/, "")}${path}`, {
    method: "GET",
    headers: sent,
    body: "",
    timeout: TIMEOUT,
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`R2 returned ${response.status}`);
  return response.text();
}
