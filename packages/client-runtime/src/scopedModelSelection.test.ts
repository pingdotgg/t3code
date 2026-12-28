import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderAuth } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  localModelSelectionPatch,
  localProviderInstanceId,
  modelSelectionsAreMixed,
} from "./scopedModelSelection.ts";

const work: ServerProviderAuth = {
  status: "authenticated",
  email: "me@example.test",
  workspaceId: "work",
};
const instance = (id: string, auth: ServerProviderAuth = work, driver = "codex") => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  auth,
});
const laptop = [instance("codex_laptop")];
const laptopId = laptop[0]!.instanceId;
const serverId = ProviderInstanceId.make("codex_server");

describe("localProviderInstanceId", () => {
  // regression: #30270 an account added on two machines has a different ID on each
  it("finds the same account under the destination's own ID", () => {
    expect(
      localProviderInstanceId(laptopId, laptop, [
        instance("codex_server", { ...work, email: " Me@Example.test" }),
        instance("codex", { ...work, workspaceId: "personal" }),
      ]),
    ).toBe(serverId);
  });

  it("keeps an ID the destination has, whichever account is signed in there", () => {
    expect(
      localProviderInstanceId(laptopId, laptop, [
        instance("codex_laptop", { ...work, workspaceId: "personal" }),
        instance("codex_server"),
      ]),
    ).toBe(laptopId);
  });

  it.each([
    ["another workspace", [instance("codex_server", { ...work, workspaceId: "personal" })]],
    ["another provider", [instance("codex_server", work, "claudeAgent")]],
    ["no workspace reported", [instance("codex_server", { status: "authenticated" })]],
    ["a signed-out account", [instance("codex_server", { ...work, status: "unauthenticated" })]],
    ["a custom endpoint", [instance("codex_server", { ...work, endpoint: "https://proxy.test" })]],
    ["two instances of the account", [instance("codex_server"), instance("codex_other")]],
  ])("does not guess across %s", (_case, server) => {
    expect(localProviderInstanceId(laptopId, laptop, server)).toBe(laptopId);
  });
});

describe("localModelSelectionPatch", () => {
  const selection = { instanceId: laptopId, model: "gpt-6-luna" };

  it("renames only the provider instance of a model selection", () => {
    const patch = { defaultModelSelection: selection, threadTitleInstructions: "Short" };
    expect(
      localModelSelectionPatch(patch, { settings: DEFAULT_SERVER_SETTINGS, providers: laptop }, [
        instance("codex_server"),
      ]),
    ).toEqual({
      defaultModelSelection: { instanceId: serverId, model: "gpt-6-luna" },
      threadTitleInstructions: "Short",
    });
  });

  it("returns the same patch where the destination uses the same ID", () => {
    const patch = { defaultModelSelection: selection, fallbackModelSelection: null };
    expect(
      localModelSelectionPatch(
        patch,
        { settings: DEFAULT_SERVER_SETTINGS, providers: laptop },
        laptop,
      ),
    ).toBe(patch);
  });
});

describe("modelSelectionsAreMixed", () => {
  const server = [instance("codex_server")];
  const on = (providers: typeof laptop, instanceId: ProviderInstanceId, model = "gpt-6-luna") => ({
    providers,
    selection: { instanceId, model },
  });

  it("reads one account and model under two IDs as one value", () => {
    expect(modelSelectionsAreMixed([on(laptop, laptopId), on(server, serverId)])).toBe(false);
  });

  it("still reports a different model, a different account, or an unset machine", () => {
    expect(modelSelectionsAreMixed([on(laptop, laptopId), on(server, serverId, "gpt-6-sol")])).toBe(
      true,
    );
    expect(
      modelSelectionsAreMixed([
        on(laptop, laptopId),
        on([instance("codex_server", { ...work, workspaceId: "personal" })], serverId),
      ]),
    ).toBe(true);
    expect(
      modelSelectionsAreMixed([on(laptop, laptopId), { providers: server, selection: null }]),
    ).toBe(true);
  });
});
