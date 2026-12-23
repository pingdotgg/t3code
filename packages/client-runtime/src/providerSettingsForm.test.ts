import { describe, expect, it } from "vite-plus/test";
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "./sourceControlClients.ts";

import { providerClients } from "./providerClients.ts";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
} from "./providerSettingsForm.ts";

describe("ProviderSettingsForm helpers", () => {
  it("defaults to automatic discovery for existing Codex and persists an explicit opt-out", () => {
    const codex = providerClients.get(ProviderDriverKind.make("codex"))!;
    const fields = deriveProviderSettingsFields(codex, {});
    const toggle = fields.find((field) => field.key === "autoDiscoverModels")!;
    expect(toggle).toMatchObject({ control: "switch", defaultBooleanValue: true });
    const catalog = {
      modelCatalogUrl: "https://gateway.example/v1/models",
      modelCatalogApiKeyEnv: "MODEL_TOKEN",
    };
    const disabled = nextProviderConfigWithFieldValue(catalog, toggle, false);
    expect(disabled).toEqual({ ...catalog, autoDiscoverModels: false });
    expect(nextProviderConfigWithFieldValue(disabled, toggle, true)).toEqual(catalog);
    for (const key of Object.keys(catalog)) {
      expect(fields.find((field) => field.key === key)?.placeholder).toBe("Automatic");
    }
    const managed = deriveProviderSettingsFields(codex, { ...disabled, setupMode: "managed" });
    expect(managed.some((field) => field.key in disabled!)).toBe(false);
  });

  it("shows catalog endpoint and authentication settings for local ACP providers", () => {
    const acp = providerClients.get(ProviderDriverKind.make("acpRegistry"))!;
    const keys = deriveProviderSettingsFields(acp, { source: "local" }).map((field) => field.key);
    expect(keys).toContain("modelCatalogUrl");
    expect(keys).toContain("modelCatalogApiKeyEnv");
    expect(keys).not.toContain("modelCatalogAliases");
  });

  it("shows sandbox review settings only for local ACP commands", () => {
    const acp = providerClients.get(ProviderDriverKind.make("acpRegistry"))!;
    const keys = (source: string) =>
      deriveProviderSettingsFields(acp, { source }).map((f) => f.key);
    for (const field of ["sandboxDecisionModel", "sandboxReviewModel", "sandboxReviewPolicy"]) {
      expect(keys("local")).toContain(field);
      expect(keys("registry")).not.toContain(field);
    }
  });

  it("links the Bitbucket API token description to token creation with the required scopes", () => {
    const settingsSchema = sourceControlClients.get("bitbucket").settings;
    if (settingsSchema === undefined) throw new Error("Bitbucket has no settings schema");
    const field = deriveProviderSettingsFields({ settingsSchema }).find(
      (candidate) => candidate.key === "apiToken",
    );
    const link = field?.descriptionLink;
    if (link === undefined) throw new Error("The API token description has no creation link");
    const url = new URL(link.href);

    expect(field).toMatchObject({
      control: "password",
      secret: true,
      description: "Reaches every repository your Atlassian account can.",
    });
    expect(link.label).toBe("Create an API token");
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://id.atlassian.com/manage-profile/security/api-tokens",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autofillToken: "",
      appId: "bitbucket",
      expiryDays: "30",
      selectedScopes: JSON.stringify([
        "read:user:bitbucket",
        "read:workspace:bitbucket",
        "read:repository:bitbucket",
        "write:repository:bitbucket",
        "admin:repository:bitbucket",
        "read:pullrequest:bitbucket",
        "write:pullrequest:bitbucket",
        "read:pipeline:bitbucket",
        "write:pipeline:bitbucket",
      ]),
    });
  });

  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveProviderSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("does not store a text value its field's schema rejects", () => {
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();
    const autoCompactWindow = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "autoCompactWindow",
    );
    expect(autoCompactWindow).toBeDefined();

    for (const invalid of ["300k", "50000"]) {
      expect(
        nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
      ).toEqual({ launchArgs: "--x" });
    }
    expect(
      nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
    ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});

describe("toCommandArgumentRows", () => {
  it("keeps row ids across an outside edit unless a duplicate value lost a copy", () => {
    const rows = toCommandArgumentRows(["--a", "--b", "--x", "--x"]);
    const ids = rows.map((row) => row.id);

    expect(toCommandArgumentRows(["--b", "--x", "--x"], rows).map((row) => row.id)).toEqual(
      ids.slice(1),
    );
    const afterDuplicateRemoved = toCommandArgumentRows(["--a", "--b", "--x"], rows);
    expect(afterDuplicateRemoved.map((row) => row.id).slice(0, 2)).toEqual(ids.slice(0, 2));
    expect(ids).not.toContain(afterDuplicateRemoved[2]!.id);
  });
});
