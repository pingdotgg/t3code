import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { type CloudAuth, makeAuth, seedCliClient } from "./auth.ts";
import { findLegacySecret } from "./authDataCrypto.ts";

export class AuthService extends Context.Service<AuthService, CloudAuth>()(
  "@cabricode/cloud/auth/AuthService",
) {}

export const layer = Layer.effect(
  AuthService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    yield* db.run("seed-cli-client", seedCliClient);
    const config = yield* CloudConfig.CloudConfig;
    const legacySecret = yield* db.run("find-legacy-auth-secret", (tx) =>
      findLegacySecret(tx, config),
    );
    return makeAuth(db.handle, config, legacySecret);
  }),
);
