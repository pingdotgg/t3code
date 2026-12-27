import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionProfile,
  BearerConnectionTarget,
  mapRemoteEnvironmentError,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { savedStatus } from "../components/settings/connections/savedEnvironmentView.ts";
import { messagesFor } from "../i18n/messages.ts";
import { EnvironmentEntry, isLocalEnvironment, presentEntry } from "./Environments.ts";

const encodeEntry = Schema.encodeSync(EnvironmentEntry);
const decodeEntry = Schema.decodeSync(EnvironmentEntry);

const entry = (address: string | null, ssh?: boolean) => ({
  environmentId: EnvironmentId.make("env-1"),
  label: "Server",
  primary: false,
  phase: "connected",
  error: null,
  address,
  ...(ssh === undefined ? {} : { ssh }),
});

it("treats a loopback server as local unless an SSH tunnel reaches it, as apps/web", () => {
  assert.isTrue(isLocalEnvironment(entry("http://127.0.0.1:3773")));
  assert.isFalse(isLocalEnvironment(entry("http://127.0.0.1:41234", true)));
  assert.isFalse(isLocalEnvironment(entry("http://100.64.0.2:3773")));
  assert.isFalse(isLocalEnvironment(entry(null)));
  assert.isFalse(isLocalEnvironment(undefined));
});

it("an environment whose sign-in the host refused still fits the app's model, and names its host", () => {
  const environmentId = EnvironmentId.make("env-1");
  const connectionId = "bearer:http://100.64.0.2:3773";
  const entry = presentEntry(
    environmentId,
    {
      target: new BearerConnectionTarget({ environmentId, label: "Mac mini", connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: "Mac mini",
          httpBaseUrl: "http://100.64.0.2:3773",
          wsBaseUrl: "ws://100.64.0.2:3773",
        }),
      ),
      enabled: true,
    },
    {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "blocked",
      attempt: 1,
      lastFailure: mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          credentialFailureReason: "session_expired",
          traceId: "trace-expired",
        }),
        "direct",
      ),
    },
    Option.none(),
  );
  // The headline names the host, so gt-i18n marks it as an object rather than a string.
  const encoded = encodeEntry(entry);
  assert.strictEqual(
    savedStatus(decodeEntry(encoded), messagesFor("en")).text,
    "Connection failed: This device's session on Mac mini expired",
  );
});
