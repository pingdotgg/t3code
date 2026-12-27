import * as Schema from "effect/Schema";

export interface AuthFailure {
  readonly status?: number;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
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

/** The ID in a pasted invitation: the ID itself, or a link that ends in it or carries it. */
export function parseInvitationId(input: string): string | null {
  const text = input.trim();
  if (!/^https?:\/\//i.test(text)) return /^[\w-]+$/.test(text) ? text : null;
  try {
    const url = new URL(text);
    const id =
      url.searchParams.get("invitationId") ??
      url.searchParams.get("invitation") ??
      url.pathname.split("/").findLast(Boolean) ??
      "";
    return /^[\w-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}
