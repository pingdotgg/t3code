import { describe, expect, it } from "vite-plus/test";
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { makeProviderSettingsSchema, ProviderDriverKind, SettingsSecretValue, TrimmedString } from "@t2code/contracts";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "./sourceControlClients.ts";

import { providerClients } from "./providerClients.ts";
import { deriveProviderSettingsFields, nextProviderConfigWithFieldValue, reconcileRowsDraft, seedRowsDraft, toCommandArgumentRows } from "./providerSettingsForm.ts";

describe("ProviderSettingsForm helpers", () => {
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

  it("uses a dedicated environment field instead of legacy Cursor CLI settings", () => {
    const cursor = providerClients.get(ProviderDriverKind.make("cursor"));

    expect(cursor).toBeDefined();
    expect(deriveProviderSettingsFields(cursor!)).toEqual([]);
    expect(cursor?.environmentFields).toEqual([
      {
        name: "CURSOR_API_KEY",
        label: "Grok Build API key",
        description: "Optional. Overrides browser sign-in for this provider.",
        placeholder: "Paste API key",
        sensitive: true,
      },
    ]);
  });

  it("exposes ACP Registry as an instance-only configurable driver", () => {
    const acpRegistry = providerClients.get(ProviderDriverKind.make("acpRegistry"));

    expect(acpRegistry).toBeDefined();
    expect(acpRegistry?.hasDefaultInstance).toBe(false);
    expect(deriveProviderSettingsFields(acpRegistry!).map((field) => field.key)).toEqual([
      "source",
      "agentId",
      "commandPath",
      "authMethodId",
    ]);
  });

  it("shows the local executable without registry identity or authentication fields", () => {
    const acpRegistry = providerClients.get(ProviderDriverKind.make("acpRegistry"));
    expect(
      deriveProviderSettingsFields(acpRegistry!, { source: "local" }).map((field) => field.key),
    ).toEqual(["source", "commandPath"]);
  });

  it("derives a select control with its choices for the Antigravity sign-in method", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"));
    expect(antigravity).toBeDefined();

    const fields = deriveProviderSettingsFields(antigravity!);
    expect(fields.map((field) => field.key)).toEqual([
      "authMethod",
      "apiKey",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    const authMethod = fields.find((field) => field.key === "authMethod");
    expect(authMethod).toMatchObject({ control: "select", clearWhenEmpty: "omit" });
    expect(authMethod?.options?.map((option) => option.value)).toEqual([
      "oauth-personal",
      "oauth-business",
      "gemini-api-key",
      "agent-platform",
    ]);
    expect(fields.find((field) => field.key === "apiKey")?.control).toBe("password");
  });

  it("shows the auto-compaction threshold for Claude providers", () => {
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();

    expect(deriveProviderSettingsFields(claude!).map((field) => field.key)).toEqual([
      "binaryPath",
      "homePath",
      "autoCompactWindow",
      "idleCompaction",
      "launchArgs",
    ]);
  });

  it("registers fx with its glyph and binary setting", () => {
    const fx = providerClients.get(ProviderDriverKind.make("fx"));
    expect(fx).toMatchObject({ label: "fx" });
    expect(deriveProviderSettingsFields(fx!).map((field) => field.key)).toEqual(["binaryPath"]);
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

  it("shows Antigravity credential fields only for the sign-in methods that read them, or while set", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"));
    expect(antigravity).toBeDefined();
    const keysFor = (value?: unknown) =>
      deriveProviderSettingsFields(antigravity!, value).map((field) => field.key);

    expect(keysFor({})).toEqual(["authMethod", "binaryPath"]);
    expect(
      keysFor({
        authMethod: "oauth-personal",
        apiKey: { provider: "vault", reference: "antigravity" },
        gcpLocation: "us-central1",
      }),
    ).toEqual(["authMethod", "apiKey", "gcpLocation", "binaryPath"]);
    expect(keysFor({ authMethod: "oauth-business" })).toEqual([
      "authMethod",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "gemini-api-key" })).toEqual([
      "authMethod",
      "apiKey",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "agent-platform" })).toEqual([
      "authMethod",
      "apiKey",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor()).toEqual(["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"]);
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

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps rows when an equal value arrives with a new identity", () => {
    const draft = seedRowsDraft(["a"], toRows);
    expect(reconcileRowsDraft(draft, ["a"], equal, toRows)).toBe(draft);
  });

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
