import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { expect, it } from "@effect/vitest";

import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import { handoffAccount, handoffProviderInstance } from "./providerAccount.ts";

const login = ProviderRegistryMock.codexLogin;
const projectId = ProjectId.make("project:box");

const instance = (
  instanceId: string,
  auth: Partial<ServerProvider["auth"]> = {},
  rest: Partial<ServerProvider> = {},
): ServerProvider => ({
  ...login,
  ...rest,
  instanceId: ProviderInstanceId.make(instanceId),
  auth: { ...login.auth, ...auth },
});

const landsOn = (
  from: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  projectSettingsOverrides: ServerSettings["projectSettingsOverrides"] = {},
) => {
  const { instanceId, refusal } = handoffProviderInstance({
    handoffId: "move",
    requested: from.instanceId,
    account: handoffAccount("move", from),
    providers,
    settings: {
      providerInstances: Object.fromEntries(
        providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
      ),
      projectSettingsOverrides,
    },
    projectId,
  });
  return refusal ?? instanceId;
};

it("a move lands on the instance signed in to the thread's account", () => {
  const work = instance("codex_work");
  const personal = instance("codex", { email: "other@example.com" });
  expect(landsOn(login, [personal, work])).toBe(work.instanceId);
  // The same id wins when it is the same account, and another workspace of the login never does.
  expect(landsOn(login, [work, login])).toBe(login.instanceId);
  expect(landsOn(login, [instance("codex_other", { workspaceId: "another" })])).toBe("codex");
  // A confirmed workspace beats the same id whose workspace is not known yet.
  const unprobed = instance("codex", { workspaceId: undefined });
  expect(landsOn(login, [unprobed, work])).toBe(work.instanceId);
  expect(landsOn(login, [work, unprobed])).toBe(work.instanceId);
  // A ChatGPT connection reports no workspace, and each server registers its own profile id.
  const managed = instance("codex_a", { workspaceId: undefined, profileId: "oaiapp_a" });
  const managedHere = instance("codex_b", { workspaceId: undefined, profileId: "oaiapp_b" });
  expect(landsOn(managed, [managedHere])).toBe(managedHere.instanceId);
});

it("a move is not continued on the thread's instance signed in to another account", () => {
  const otherWorkspace = instance("codex", { workspaceId: "personal" });
  const otherLogin = instance("codex", { email: "other@example.com" });
  expect(landsOn(login, [otherWorkspace])).toBe("otherAccount");
  expect(landsOn(login, [otherLogin])).toBe("otherAccount");
  expect(landsOn(login, [otherLogin, instance("codex_work")])).toBe("codex_work");
  // Signed out or turned off, it shows no account in use: the move goes on as before.
  expect(landsOn(login, [{ ...otherLogin, enabled: false }])).toBe("codex");
  expect(
    landsOn(login, [instance("codex", { email: "other@example.com", status: "unauthenticated" })]),
  ).toBe("codex");

  // An instance this machine does not have, or has turned off, cannot run the thread at all.
  const personal = instance("codex_personal", { email: "other@example.com" });
  expect(landsOn(instance("codex_work"), [personal])).toBe("notEnabled");
  expect(
    landsOn(login, [login], {
      [projectId]: { providerInstances: { [login.instanceId]: { enabled: false } } },
    }),
  ).toBe("notEnabled");
});

it("a move keeps the thread's instance unless another one is known to be its account", () => {
  const pending = instance(
    "codex",
    { status: "unknown", email: undefined, workspaceId: undefined },
    { installed: false, status: "warning" },
  );
  const signedOut = instance("codex", { status: "unauthenticated" });
  // A first check still running, or a sign-in since the last one, reads the same as missing.
  expect(landsOn(login, [pending])).toBe("codex");
  expect(landsOn(login, [signedOut])).toBe("codex");
  expect(landsOn(login, [])).toBe("codex");

  const off = instance("codex_off", {}, { enabled: false });
  const out = instance("codex_out", { status: "unauthenticated" });
  const offForProject = instance("codex_project");
  expect(
    landsOn(login, [off, out, offForProject], {
      [projectId]: { providerInstances: { [offForProject.instanceId]: { enabled: false } } },
    }),
  ).toBe("codex");

  // Two instances that agree only on the login may be different workspaces of it.
  const first = instance("codex_a", { workspaceId: undefined });
  const second = instance("codex_b", { workspaceId: undefined });
  expect(landsOn(login, [first, second])).toBe("codex");
  expect(landsOn(login, [first])).toBe(first.instanceId);
});
