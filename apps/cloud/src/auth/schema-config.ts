/** Read only by `pnpm run auth:generate`, which derives `auth-schema.ts` from the plugins. */
import { drizzle } from "drizzle-orm/node-postgres";
import * as Redacted from "effect/Redacted";

import { makeAuth } from "./auth.ts";

export const auth = makeAuth(drizzle.mock(), {
  publicOrigin: "https://cloud.example.com",
  webOrigins: ["https://app.example.com"],
  authSecret: Redacted.make("schema-generation-only-schema-generation-only"),
  previousAuthSecrets: [],
  allowPublicSignup: false,
});
