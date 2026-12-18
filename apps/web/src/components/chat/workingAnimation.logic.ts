import {
  type WorkingAnimationCustomKind,
  type WorkingAnimationCustomSource,
} from "@t3tools/contracts/settings";

const MAX_CUSTOM_WORKING_ANIMATION_BYTES = 2 * 1024 * 1024;
const MAX_CUSTOM_WORKING_ANIMATION_URL_LENGTH = 4096;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SAFE_DATA_IMAGE_PATTERN =
  /^data:image\/(?:gif|png|jpeg|webp|apng|avif);base64,[A-Za-z0-9+/=]+$/i;
const DATA_URL_BASE64_PREFIX = /^data:[^;,]*;base64,/i;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/apng",
  "image/avif",
]);
const EXTENSION_TO_IMAGE_MIME: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.gif$/i, "image/gif"],
  [/\.png$/i, "image/png"],
  [/\.jpe?g$/i, "image/jpeg"],
  [/\.webp$/i, "image/webp"],
  [/\.apng$/i, "image/apng"],
  [/\.avif$/i, "image/avif"],
];

function resolveSupportedImageMimeType(file: Pick<File, "name" | "type">): string | null {
  const declaredType = file.type.trim().toLowerCase();
  if (SUPPORTED_IMAGE_MIME_TYPES.has(declaredType)) {
    return declaredType;
  }
  if (declaredType !== "" && declaredType !== "application/octet-stream") {
    return null;
  }
  for (const [pattern, mimeType] of EXTENSION_TO_IMAGE_MIME) {
    if (pattern.test(file.name)) {
      return mimeType;
    }
  }
  return null;
}

export function normalizeWorkingAnimationColor(value: string): string {
  const trimmed = value.trim();
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : "";
}

export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isSafeWorkingAnimationImageSrc(value: string): boolean {
  const trimmed = value.trim();
  return SAFE_DATA_IMAGE_PATTERN.test(trimmed) || isSafeHttpUrl(trimmed);
}

export function parseLottieAnimationData(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      !Array.isArray(candidate.layers) ||
      typeof candidate.fr !== "number" ||
      !Number.isFinite(candidate.fr) ||
      typeof candidate.w !== "number" ||
      !Number.isFinite(candidate.w) ||
      typeof candidate.h !== "number" ||
      !Number.isFinite(candidate.h) ||
      (Array.isArray(candidate.segments) && candidate.segments.length > 0)
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export function sanitizeLottieAnimationData(raw: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(raw);
  // lottie-web's FontManager injects <style>/<link> elements into document.head from
  // fonts.list[].fPath (e.g. fOrigin: "p"). Strip font definitions so untrusted Lottie
  // animations cannot inject document-wide CSS or load external stylesheets.
  delete cloned.fonts;

  if (Array.isArray(cloned.assets)) {
    cloned.assets = cloned.assets.map((asset) => {
      if (typeof asset !== "object" || asset === null || Array.isArray(asset)) {
        return asset;
      }
      const record = asset as Record<string, unknown>;
      // Precomposition assets contain layers and no image path.
      if (Array.isArray(record.layers) || typeof record.p !== "string") {
        return record;
      }
      const prefix = typeof record.u === "string" ? record.u : "";
      const combined = record.e === 1 ? record.p : `${prefix}${record.p}`;
      if (isSafeWorkingAnimationImageSrc(combined)) {
        return record;
      }
      const { u: _u, p: _p, ...rest } = record;
      return rest;
    });
  }

  return cloned;
}

export async function fetchAndSanitizeLottieUrl(
  url: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!isSafeHttpUrl(url)) return null;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    void response.body?.cancel();
    return null;
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
      void response.body?.cancel();
      return null;
    }
  }

  let text: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
      return null;
    }
  }

  const parsed = parseLottieAnimationData(text);
  return parsed ? sanitizeLottieAnimationData(parsed) : null;
}

export type CustomAnimationParseResult =
  | { readonly ok: true; readonly source: WorkingAnimationCustomSource }
  | {
      readonly ok: false;
      readonly error:
        | "too-large"
        | "unsupported-file"
        | "invalid-lottie"
        | "invalid-url"
        | "read-failed";
    };

export async function readCustomAnimationFile(file: File): Promise<CustomAnimationParseResult> {
  if (file.size > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
    return { ok: false, error: "too-large" };
  }

  const isJson =
    file.type === "application/json" ||
    file.type === "text/json" ||
    file.name.toLowerCase().endsWith(".json");

  if (isJson) {
    try {
      const text = await file.text();
      if (!parseLottieAnimationData(text)) {
        return { ok: false, error: "invalid-lottie" };
      }
      return {
        ok: true,
        source: {
          kind: "lottie",
          data: text,
          label: file.name,
        },
      };
    } catch {
      return { ok: false, error: "read-failed" };
    }
  }

  const resolvedImageMime = resolveSupportedImageMimeType(file);
  if (!resolvedImageMime) {
    return { ok: false, error: "unsupported-file" };
  }

  const blobToRead =
    file.type.trim().toLowerCase() === resolvedImageMime
      ? file
      : file.slice(0, file.size, resolvedImageMime);

  return new Promise<CustomAnimationParseResult>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const rawResult = typeof reader.result === "string" ? reader.result : "";
      const result = DATA_URL_BASE64_PREFIX.test(rawResult)
        ? rawResult.replace(DATA_URL_BASE64_PREFIX, `data:${resolvedImageMime};base64,`)
        : rawResult;
      if (!isSafeWorkingAnimationImageSrc(result)) {
        resolve({ ok: false, error: "unsupported-file" });
        return;
      }
      resolve({
        ok: true,
        source: {
          kind: "image",
          data: result,
          label: file.name,
        },
      });
    };
    reader.onerror = () => resolve({ ok: false, error: "read-failed" });
    reader.readAsDataURL(blobToRead);
  });
}

export function parseCustomAnimationUrl(
  rawInput: string,
  preferredKind?: WorkingAnimationCustomKind,
): CustomAnimationParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "invalid-url" };
  }

  if (trimmed.startsWith("{")) {
    if (new TextEncoder().encode(trimmed).byteLength > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
      return { ok: false, error: "too-large" };
    }
    if (!parseLottieAnimationData(trimmed)) {
      return { ok: false, error: "invalid-lottie" };
    }
    return {
      ok: true,
      source: {
        kind: "lottie",
        data: trimmed,
        label: "animation.json",
      },
    };
  }

  if (!isSafeHttpUrl(trimmed)) {
    return { ok: false, error: "invalid-url" };
  }
  if (trimmed.length > MAX_CUSTOM_WORKING_ANIMATION_URL_LENGTH) {
    return { ok: false, error: "too-large" };
  }

  let pathname = "";
  let label = trimmed;
  try {
    const url = new URL(trimmed);
    pathname = url.pathname.toLowerCase();
    const lastSegment = url.pathname.split("/").filter(Boolean).at(-1);
    label = lastSegment ? decodeURIComponent(lastSegment) : url.hostname;
  } catch {
    return { ok: false, error: "invalid-url" };
  }

  const kind: WorkingAnimationCustomKind =
    preferredKind ?? (pathname.endsWith(".json") ? "lottie" : "image");

  return {
    ok: true,
    source: {
      kind,
      data: trimmed,
      label,
    },
  };
}
