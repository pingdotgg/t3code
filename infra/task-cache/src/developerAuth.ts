import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export type CredentialRole = "writer" | "reader";

/** The slice of a KV namespace that holds `<role>/<name>` → SHA-256 hex digest of the token. */
export interface CredentialStore {
  get(key: string, options: { cacheTtl: number }): Promise<string | null>;
}

export const credentialKey = (role: CredentialRole, name: string) => `${role}/${name}`;

export const isCredentialName = (name: string) => /^[a-z0-9-]{1,64}$/.test(name);

// KV's minimum edge cache; a revoked token keeps working for at most this long.
const cacheTtl = 60;

export const developerIdentity = Effect.fn("TaskCache.developerIdentity")(function* (
  request: Request,
  credentials: CredentialStore,
  role: CredentialRole,
) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.toLowerCase().startsWith("basic ")) return undefined;
  if (authorization.length > 1024) return null;

  const decoded = Option.liftThrowable(atob)(authorization.slice(6));
  if (decoded._tag === "None") return null;
  const separator = decoded.value.indexOf(":");
  const name = decoded.value.slice(0, separator);
  const token = decoded.value.slice(separator + 1);
  if (separator < 1 || !isCredentialName(name) || token.length < 32) return null;
  // A store outage denies the request; callers fall back to running the task.
  const expected = yield* Effect.promise(() =>
    credentials.get(credentialKey(role, name), { cacheTtl }).catch(() => null),
  );
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) return null;
  const digest = new Uint8Array(
    yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  );
  const actual = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let difference = 0;
  for (let index = 0; index < actual.length; index++) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0 ? name : null;
});
