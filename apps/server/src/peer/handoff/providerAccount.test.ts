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
) =>
  handoffProviderInstance({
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

it("a move lands on the instance signed in to the thread's account", () => {
  const work = instance("codex_work");
  const personal = instance("codex", { email: "other@example.com" });
  expect(landsOn(login, [personal, work])).toBe(work.instanceId);
  // The same id wins when it is the same account, and another workspace of the login never does.
  expect(landsOn(login, [work, login])).toBe(login.instanceId);
  expect(landsOn(login, [instance("codex_other", { workspaceId: "another" })])).toBe("codex");
  // Managed Codex reports a profile that CLI Codex omits.
  const managed = instance("managed", { profileId: "client" });
  expect(landsOn(managed, [work])).toBe(work.instanceId);
  expect(landsOn(managed, [instance("codex_2", { profileId: "another" })])).toBe("managed");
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
