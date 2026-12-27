import * as Schema from "effect/Schema";

export interface AuthFailure {
  readonly status?: number;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  /** What the cloud's own endpoints send instead of `message`. */
  readonly detail?: string | undefined;
}

interface SessionState {
  readonly data: unknown;
  readonly error: AuthFailure | null;
  readonly isPending: boolean;
}

export const isSessionData = Schema.is(
  Schema.Struct({
    user: Schema.Struct({ id: Schema.NonEmptyString, name: Schema.String, email: Schema.String }),
  }),
);

/**
 * The stored session answers while the server is unreachable. Only a confirmed sign-out may read as
 * null: it removes the account's saved environments.
 */
export function readSession({ data, error, isPending }: SessionState) {
  if (isSessionData(data)) return data;
  if (data === null && (error === null ? !isPending : error.status === 401)) return null;
  throw new Error("The account session is not known yet.", { cause: error });
}

/**
 * Prefixes of the session cookies this server sets. Over HTTPS they are `__Host-` cookies. The Expo
 * client strips `__Host-` from a name before it compares, so the bare prefix has to stay listed or
 * no session is ever stored.
 */
export const sessionCookiePrefixes = (relayUrl: string): Array<string> =>
  relayUrl.startsWith("https://") ? ["__Host-cabricode", "cabricode"] : ["cabricode"];
