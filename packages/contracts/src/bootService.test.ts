import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import {
  BootServiceControlError,
  BootServiceSetEnabledInput,
  BootServiceStatus,
  bootServiceStartsUnattended,
} from "./index.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const unavailable = { _tag: "unavailable", reason: "desktop-app-hosted" } as const;
const off = { _tag: "off", startsAt: "boot", turnOnRestartsServer: true } as const;
const installing = { _tag: "installing", startsAt: "boot" } as const;
const on = { _tag: "on", startsAt: "boot", version: "1.2.3" } as const;
const needsLingering = {
  _tag: "needs-lingering",
  startsAt: "boot",
  lingerCommand: "sudo loginctl enable-linger dev",
} as const;
const failed = {
  _tag: "failed",
  startsAt: "boot",
  reason: "command-failed",
  detail: "systemctl failed\nSee /tmp/t3.log",
  turnOnRestartsServer: true,
} as const;

const variants = [unavailable, off, installing, on, needsLingering, failed];
const unavailableReasons = [
  "desktop-app-hosted",
  "dev-server",
  "unsupported-platform",
  "no-service-manager",
] as const;
const failureReasons = [
  "user-manager-unavailable",
  "linger-unavailable",
  "runtime-download-failed",
  "other-home-installed",
  "update-pending",
  "another-server-running",
  "command-failed",
] as const;

const decodeStatus = Schema.decodeUnknownEffect(BootServiceStatus);
const encodeStatus = Schema.encodeEffect(BootServiceStatus);
const decodeSetEnabledInput = Schema.decodeEffect(BootServiceSetEnabledInput);
const decodeUnknownSetEnabledInput = Schema.decodeUnknownEffect(BootServiceSetEnabledInput);
const decodeControlError = Schema.decodeEffect(BootServiceControlError);
const encodeControlError = Schema.encodeEffect(BootServiceControlError);
const decodeUnknownControlError = Schema.decodeUnknownEffect(BootServiceControlError);
const decodeCapabilities = Schema.decodeEffect(ExecutionEnvironmentCapabilities);
const decodeUnknownCapabilities = Schema.decodeUnknownEffect(ExecutionEnvironmentCapabilities);

const requireRpc = (tag: "bootService.getStatus" | "bootService.setEnabled") => {
  const rpc = WsRpcGroup.requests.get(tag);
  if (rpc === undefined) throw new Error(`${tag} is not registered`);
  return rpc;
};
const getStatusRpc = requireRpc("bootService.getStatus");
const setEnabledRpc = requireRpc("bootService.setEnabled");
const decodeGetStatusPayload = Schema.decodeEffect(getStatusRpc.payloadSchema);
const decodeSetEnabledError = Schema.decodeEffect(setEnabledRpc.errorSchema);

it.effect("declares exactly the six boot service status tags", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      BootServiceStatus.members.map((member) => member.fields._tag.schema.literal).toSorted(),
      ["failed", "installing", "needs-lingering", "off", "on", "unavailable"],
    );
  }),
);

it.effect.each([
  ...variants.map((status) => ({ name: status._tag, status })),
  {
    name: "off at login without restart",
    status: { ...off, startsAt: "login", turnOnRestartsServer: false },
  },
  { name: "installing at login", status: { ...installing, startsAt: "login" } },
  { name: "on at login", status: { ...on, startsAt: "login" } },
  { name: "on with an empty version string", status: { ...on, version: "" } },
  {
    name: "needs-lingering with an empty command string",
    status: { ...needsLingering, lingerCommand: "" },
  },
  {
    name: "failed at login without restart or diagnostic",
    status: { ...failed, startsAt: "login", detail: null, turnOnRestartsServer: false },
  },
  { name: "failed with an empty diagnostic string", status: { ...failed, detail: "" } },
  ...unavailableReasons.slice(1).map((reason) => ({
    name: reason,
    status: { ...unavailable, reason },
  })),
  ...failureReasons.slice(0, -1).map((reason) => ({ name: reason, status: { ...failed, reason } })),
] as const)("round-trips $name with its wire fields intact", ({ status }) =>
  Effect.gen(function* () {
    const decoded = yield* decodeStatus(status);
    assert.deepStrictEqual(decoded, status);
    assert.deepStrictEqual(yield* encodeStatus(decoded), status);
  }),
);

it.effect.each(
  variants.flatMap((status) =>
    Object.keys(status).map((field) => ({ tag: status._tag, field, status })),
  ),
)("rejects $tag when its required $field field is absent", ({ field, status }) =>
  Effect.gen(function* () {
    const input = { ...status };
    Reflect.deleteProperty(input, field);
    yield* Effect.flip(decodeStatus(input));
  }),
);

it.effect.each([
  { name: "an absent payload", input: undefined },
  { name: "a null payload", input: null },
  { name: "an empty payload", input: {} },
  { name: "an unknown tag", input: { ...on, _tag: "enabled" } },
  { name: "an unknown unavailable reason", input: { ...unavailable, reason: "busy" } },
  { name: "an unknown failure reason", input: { ...failed, reason: "dev-server" } },
  { name: "off with an empty trigger", input: { ...off, startsAt: "" } },
  { name: "installing with an unknown trigger", input: { ...installing, startsAt: "shutdown" } },
  { name: "on with an unknown trigger", input: { ...on, startsAt: "shutdown" } },
  { name: "failed with an unknown trigger", input: { ...failed, startsAt: "shutdown" } },
  { name: "needs-lingering at login", input: { ...needsLingering, startsAt: "login" } },
  {
    name: "needs-lingering with a numeric command",
    input: { ...needsLingering, lingerCommand: 0 },
  },
  { name: "on with a numeric version", input: { ...on, version: 0 } },
  { name: "off with a string restart flag", input: { ...off, turnOnRestartsServer: "false" } },
  {
    name: "failed with a string restart flag",
    input: { ...failed, turnOnRestartsServer: "false" },
  },
  { name: "failed with a numeric diagnostic", input: { ...failed, detail: 0 } },
])("rejects $name", ({ input }) => Effect.flip(decodeStatus(input)));

it.effect.each([
  { status: unavailable, expected: false },
  { status: off, expected: false },
  { status: { ...off, startsAt: "login", turnOnRestartsServer: false }, expected: false },
  { status: installing, expected: false },
  { status: { ...installing, startsAt: "login" }, expected: false },
  { status: on, expected: true },
  { status: { ...on, startsAt: "login" }, expected: true },
  { status: needsLingering, expected: false },
  { status: failed, expected: false },
  {
    status: { ...failed, startsAt: "login", detail: null, turnOnRestartsServer: false },
    expected: false,
  },
] as const)("reports unattended startup as $expected for $status._tag", ({ status, expected }) =>
  Effect.sync(() => {
    assert.strictEqual(bootServiceStartsUnattended(status), expected);
  }),
);

it.effect.each([true, false])("requires environment maintenance to set enabled to %s", (enabled) =>
  Effect.sync(() => {
    assert.strictEqual(WS_METHODS.bootServiceSetEnabled, "bootService.setEnabled");
    assert.strictEqual(
      CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.bootServiceSetEnabled],
      "environment:maintain",
    );
    assert.deepStrictEqual(clientRpcRequiredScopes("bootService.setEnabled", { enabled }), [
      "environment:maintain",
    ]);
  }),
);

it.effect("leaves the status read without a client guard", () =>
  Effect.sync(() => {
    assert.strictEqual(WS_METHODS.bootServiceGetStatus, "bootService.getStatus");
    assert.strictEqual(Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, "bootService.getStatus"), false);
    assert.deepStrictEqual(clientRpcRequiredScopes("bootService.getStatus", {}), []);
  }),
);

const authError = {
  _tag: "EnvironmentAuthorizationError",
  requiredScope: "environment:maintain",
  message: "Scope required.",
} as const;
const busyError = {
  _tag: "BootServiceControlError",
  reason: "busy",
  message: "A change is already in progress.",
} as const;

it.effect("registers a unary status read with an empty payload and authorization error", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decodeGetStatusPayload({}), {});
    assert.strictEqual(getStatusRpc.successSchema, BootServiceStatus);
    assert.strictEqual(getStatusRpc.errorSchema, EnvironmentAuthorizationError);
  }),
);

it.effect("registers a unary setting change that returns status and accepts both error types", () =>
  Effect.gen(function* () {
    assert.strictEqual(setEnabledRpc.payloadSchema, BootServiceSetEnabledInput);
    assert.strictEqual(setEnabledRpc.successSchema, BootServiceStatus);
    assert.include(yield* decodeSetEnabledError(authError), authError);
    assert.include(yield* decodeSetEnabledError(busyError), busyError);
  }),
);

it.effect.each([true, false])("decodes an enabled value of %s unchanged", (enabled) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decodeSetEnabledInput({ enabled }), { enabled });
  }),
);

it.effect.each([
  { name: "absent", input: {} },
  { name: "a string", input: { enabled: "false" } },
  { name: "null", input: { enabled: null } },
])("rejects an enabled value that is $name", ({ input }) =>
  Effect.flip(decodeUnknownSetEnabledInput(input)),
);

it.effect.each([...unavailableReasons, "busy"] as const)(
  "preserves a control error with reason %s",
  (reason) =>
    Effect.gen(function* () {
      const input = { ...busyError, reason };
      const decoded = yield* decodeControlError(input);
      assert.instanceOf(decoded, BootServiceControlError);
      assert.deepStrictEqual(yield* encodeControlError(decoded), input);
    }),
);

it.effect.each([
  { name: "a failure reason", input: { ...busyError, reason: "command-failed" } },
  { name: "an absent reason", input: { _tag: busyError._tag, message: busyError.message } },
  { name: "an absent message", input: { _tag: busyError._tag, reason: busyError.reason } },
  { name: "a non-string message", input: { ...busyError, message: false } },
])("rejects a control error with $name", ({ input }) =>
  Effect.flip(decodeUnknownControlError(input)),
);

it.effect("decodes an older server's capabilities with boot service control absent", () =>
  Effect.gen(function* () {
    const input = { repositoryIdentity: true, connectionProbe: true };
    const decoded = yield* decodeCapabilities(input);
    assert.deepStrictEqual(decoded, input);
  }),
);

it.effect.each([true, false])(
  "preserves an advertised boot service control value of %s",
  (bootServiceControl) =>
    Effect.gen(function* () {
      const decoded = yield* decodeCapabilities({
        bootServiceControl,
      });
      assert.deepStrictEqual(decoded, { repositoryIdentity: false, bootServiceControl });
    }),
);

it.effect.each([
  { name: "a string", bootServiceControl: "true" },
  { name: "null", bootServiceControl: null },
  { name: "an explicitly undefined value", bootServiceControl: undefined },
])("rejects boot service control when the key holds $name", ({ bootServiceControl }) =>
  Effect.flip(decodeUnknownCapabilities({ bootServiceControl })),
);
