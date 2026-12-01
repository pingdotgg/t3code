import { assert, it } from "@effect/vitest";
import { AuthAdministrativeClientScopes, AuthSessionId } from "@t3tools/contracts";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { ownTapOf } from "./rpcHandlers.ts";

const session = (method: AuthenticatedSession["method"]): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(`s-${method}`),
  subject: "rhea",
  method,
  scopes: AuthAdministrativeClientScopes,
});

it("counts a signed-in browser or a key-bound device as the person's own tap, never an issued API key", () => {
  assert.isTrue(ownTapOf(session("browser-session-cookie")));
  assert.isTrue(ownTapOf(session("dpop-access-token")));
  // An API key acts as its person, but can't widen who sees a file or empty Trash.
  assert.isFalse(ownTapOf(session("bearer-access-token")));
});
