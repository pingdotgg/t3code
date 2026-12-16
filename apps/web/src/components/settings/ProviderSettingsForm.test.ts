import { describe, expect, it } from "vite-plus/test";
import {
  makeProviderSettingsSchema,
  ProviderDriverKind,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { providerClients } from "./providerDriverMeta";
import {
  canonicalProviderConfigKey,
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcilePendingConfigState,
  reconcileRowsDraft,
  seedRowsDraft,
  settlePendingConfigEdit,
  toCommandArgumentRows,
  type PendingConfigEdit,
  type PendingConfigState,
} from "./ProviderSettingsForm";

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

  it("exposes ACP model name regex settings for registry and local instances and preserves whitespace replacements", () => {
    const acp = providerClients.get(ProviderDriverKind.make("acpRegistry"));
    expect(acp).toBeDefined();

    const registryFields = deriveProviderSettingsFields(acp!, { source: "registry" });
    expect(registryFields.map((field) => field.key)).toEqual([
      "source",
      "agentId",
      "commandPath",
      "authMethodId",
      "modelNamePattern",
      "modelNameReplacement",
    ]);

    const localFields = deriveProviderSettingsFields(acp!, { source: "local" });
    expect(localFields.map((field) => field.key)).toEqual([
      "source",
      "commandPath",
      "modelNamePattern",
      "modelNameReplacement",
    ]);

    const commandField = localFields.find((field) => field.key === "commandPath");
    const patternField = localFields.find((field) => field.key === "modelNamePattern");
    const replacementField = localFields.find((field) => field.key === "modelNameReplacement");
    expect(commandField).toMatchObject({ layout: "stacked", font: "mono" });
    expect(patternField).toMatchObject({ layout: "stacked", font: "mono" });
    expect(replacementField).toMatchObject({ layout: "stacked", font: "mono" });

    expect(
      nextProviderConfigWithFieldValue({ source: "local" }, patternField!, "[unclosed"),
    ).toEqual({ source: "local" });
    expect(nextProviderConfigWithFieldValue({ source: "local" }, patternField!, "[-_]+")).toEqual({
      source: "local",
      modelNamePattern: "[-_]+",
    });
    expect(
      nextProviderConfigWithFieldValue(
        { source: "local", modelNamePattern: "[-_]+" },
        patternField!,
        "",
      ),
    ).toEqual({ source: "local" });

    expect(nextProviderConfigWithFieldValue({ source: "local" }, replacementField!, " ")).toEqual({
      source: "local",
      modelNameReplacement: " ",
    });
    expect(
      nextProviderConfigWithFieldValue(
        { source: "local", modelNameReplacement: " " },
        replacementField!,
        "",
      ),
    ).toEqual({ source: "local" });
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

describe("canonicalProviderConfigKey", () => {
  it("treats key order, undefined properties, and undefined vs an empty object as equal", () => {
    expect(canonicalProviderConfigKey({ a: 1, b: 2 })).toBe(
      canonicalProviderConfigKey({ b: 2, a: 1 }),
    );
    expect(canonicalProviderConfigKey({ a: 1, b: undefined })).toBe(
      canonicalProviderConfigKey({ a: 1 }),
    );
    expect(canonicalProviderConfigKey(undefined)).toBe(canonicalProviderConfigKey({}));
    expect(canonicalProviderConfigKey({ nested: { a: 1, b: 2 } })).toBe(
      canonicalProviderConfigKey({ nested: { b: 2, a: 1 } }),
    );
  });

  it("preserves array order and primitive values", () => {
    expect(canonicalProviderConfigKey([1, 2])).not.toBe(canonicalProviderConfigKey([2, 1]));
    expect(canonicalProviderConfigKey({ a: "1" })).not.toBe(canonicalProviderConfigKey({ a: 1 }));
    expect(canonicalProviderConfigKey(null)).not.toBe(canonicalProviderConfigKey(undefined));
  });

  it("keeps JSON semantics for undefined inside arrays", () => {
    expect(canonicalProviderConfigKey([undefined])).toBe(canonicalProviderConfigKey([null]));
    expect(canonicalProviderConfigKey([undefined])).not.toBe(canonicalProviderConfigKey([]));
  });
});

describe("pending config edits", () => {
  const scope = "provider-instance-test";
  const edit = (
    id: number,
    expectedKey: string,
    options?: { readonly settled?: boolean; readonly raced?: boolean },
  ): PendingConfigEdit => ({
    id,
    scope,
    expectedKey,
    settled: options?.settled ?? false,
    ...(options?.raced ? { raced: true as const } : {}),
    apply: (current) => current as Record<string, unknown>,
  });
  const state = (
    storedKey: string,
    edits: ReadonlyArray<PendingConfigEdit>,
  ): PendingConfigState => ({ scope, storedKey, edits });

  it("keeps a later in-flight edit when an earlier one echoes, then clears it on its own echo", () => {
    const first = edit(1, "V1");
    const second = edit(2, "V2", { settled: true });
    const both = state("V0", [first, second]);

    const afterFirstEcho = reconcilePendingConfigState(both, scope, "V1");
    expect(afterFirstEcho.edits).toEqual([second]);

    const afterSecondEcho = reconcilePendingConfigState(afterFirstEcho, scope, "V2");
    expect(afterSecondEcho.edits).toEqual([]);
  });

  it("drops settled edits and marks in-flight ones raced on an unrelated snapshot, then removes raced on settle", () => {
    const settled = edit(1, "V1", { settled: true });
    const inflight = edit(2, "V2");
    const reconciled = reconcilePendingConfigState(
      state("V1", [settled, inflight]),
      scope,
      "external",
    );
    expect(reconciled.edits).toEqual([{ ...inflight, raced: true }]);

    expect(settlePendingConfigEdit(reconciled.edits, inflight.id, true)).toEqual([]);
  });

  it("removes an edit whose save failed", () => {
    const settled = edit(1, "V1", { settled: true });
    const failing = edit(2, "V2");
    expect(settlePendingConfigEdit([settled, failing], failing.id, false)).toEqual([settled]);
  });

  it("resets the queue when the scope changes", () => {
    const reconciled = reconcilePendingConfigState(
      state("V0", [edit(1, "V1")]),
      "another-scope",
      "V1",
    );
    expect(reconciled).toEqual({ scope: "another-scope", storedKey: "V1", edits: [] });
  });

  it("returns the same state when the stored config has not echoed", () => {
    const current = state("V0", [edit(1, "V1", { settled: true })]);
    expect(reconcilePendingConfigState(current, scope, "V0")).toBe(current);
  });
});
