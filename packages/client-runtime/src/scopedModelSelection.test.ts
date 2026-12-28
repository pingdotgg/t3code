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

const personal = { ...work, workspaceId: "personal" };
const apiKey: ServerProviderAuth = { status: "authenticated", type: "apiKey" };

describe("localProviderInstanceId", () => {
  // regression: #30270 an account added on two machines has a different ID on each
  it("finds the same account under the destination's own ID", () => {
    expect(
      localProviderInstanceId(laptopId, laptop, [
        instance("codex_server", { ...work, email: " Me@Example.test" }),
        instance("codex", personal),
      ]),
    ).toBe(serverId);
  });

  it("follows the account when the destination reuses the ID for another one", () => {
    expect(
      localProviderInstanceId(laptopId, laptop, [
        instance("codex_laptop", personal),
        instance("codex_server"),
      ]),
    ).toBe(serverId);
  });

  it("keeps the ID when several of the destination's instances share the account", () => {
    expect(
      localProviderInstanceId(laptopId, laptop, [
        instance("codex_laptop"),
        instance("codex_server"),
      ]),
    ).toBe(laptopId);
  });

  it.each([
    ["another workspace under the same ID", [instance("codex_laptop", personal)]],
    ["an API key under the same ID", [instance("codex_laptop", apiKey)]],
    ["another email under the same ID", [instance("codex_laptop", { ...work, email: "b@x.test" })]],
    ["another provider under the same ID", [instance("codex_laptop", work, "claudeAgent")]],
    ["another workspace", [instance("codex_server", personal)]],
    ["another provider", [instance("codex_server", work, "claudeAgent")]],
    [
      "no workspace reported under another ID",
      [instance("codex_server", { ...work, workspaceId: undefined })],
    ],
    ["a custom endpoint", [instance("codex_server", { ...work, endpoint: "https://proxy.test" })]],
    ["two other instances of the account", [instance("codex_server"), instance("codex_other")]],
  ])("has no instance for %s", (_case, server) => {
    expect(localProviderInstanceId(laptopId, laptop, server)).toBeNull();
  });

  it.each([
    ["has not reported its workspace", { ...work, workspaceId: undefined }],
    ["has not been checked yet", { status: "unknown" } as const],
  ])("keeps the ID while the destination's instance %s", (_case, auth) => {
    expect(localProviderInstanceId(laptopId, laptop, [instance("codex_laptop", auth)])).toBe(
      laptopId,
    );
  });

  it("goes by the ID alone when the source's account is unknown", () => {
    expect(
      localProviderInstanceId(
        laptopId,
        [instance("codex_laptop", apiKey)],
        [instance("codex_laptop", personal), instance("codex_server")],
      ),
    ).toBe(laptopId);
  });
});

describe("localModelSelectionPatch", () => {
  const selection = { instanceId: laptopId, model: "gpt-6-luna" };
  const source = { settings: DEFAULT_SERVER_SETTINGS, providers: laptop };

  it("renames only the provider instance of a model selection", () => {
    const patch = { defaultModelSelection: selection, threadTitleInstructions: "Short" };
    expect(localModelSelectionPatch(patch, source, [instance("codex_server")])).toEqual({
      defaultModelSelection: { instanceId: serverId, model: "gpt-6-luna" },
      threadTitleInstructions: "Short",
    });
  });

  it("returns the same patch where the destination uses the same ID", () => {
    const patch = { defaultModelSelection: selection, fallbackModelSelection: null };
    expect(localModelSelectionPatch(patch, source, laptop)).toBe(patch);
  });

  it("has no patch for a destination without the account", () => {
    expect(
      localModelSelectionPatch({ defaultModelSelection: selection }, source, [
        instance("codex_laptop", apiKey),
      ]),
    ).toBeNull();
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

  it("reports a different model, a different account under either ID, or an unset machine", () => {
    expect(modelSelectionsAreMixed([on(laptop, laptopId), on(server, serverId, "gpt-6-sol")])).toBe(
      true,
    );
    expect(
      modelSelectionsAreMixed([
        on(laptop, laptopId),
        on([instance("codex_server", personal)], serverId),
      ]),
    ).toBe(true);
    expect(
      modelSelectionsAreMixed([on(laptop, laptopId), { providers: server, selection: null }]),
    ).toBe(true);
    expect(
      modelSelectionsAreMixed([
        on(laptop, laptopId),
        on([instance("codex_laptop", personal)], laptopId),
      ]),
    ).toBe(true);
  });
});
