import { scrubSecretsText } from "@t3tools/shared/telemetryScrub";
import * as Schema from "effect/Schema";

export class AuditError extends Schema.TaggedError<AuditError>()("GuardrailAuditError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const under = (path: string, prefix: string) => {
  const base = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
  return path === base || path.startsWith(base + "/");
};

export function redact(text: string) {
  return scrubSecretsText(text, text.length)
    .text.replace(/\bBearer\s+\S+/gi, "[redacted]")
    .replace(
      /((?:token|password|passwd|secret|api[_-]?key|authorization|credential)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
      "$1[redacted]",
    )
    .replace(/^\s*at .+:\d+:\d+\)?$/gm, "[stack omitted]");
}

export function excerpt(text: string, detail?: string) {
  const limit = detail === "full" ? 640 : 200;
  const safe = redact(text.trim());
  return safe.length > limit ? safe.slice(0, limit) + "…" : safe;
}

export function bounded<T>(items: readonly T[], count: number, bytes: number) {
  let size = 0;
  const result: T[] = [];
  for (const item of items) {
    size += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (result.length >= count || size > bytes) break;
    result.push(item);
  }
  return result;
}
