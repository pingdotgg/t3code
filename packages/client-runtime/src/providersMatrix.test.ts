import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { matrixCount } from "./environmentMatrix.ts";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type M, mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderRows,
  findProviderRow,
  openProviderPage,
  type ProvidersEnvironment,
} from "./providersMatrix.ts";

type Auth = Partial<ServerProvider["auth"]>;
interface Claude {
  readonly auth: Auth;
  /** A custom instance; the default one without it. */
  readonly name?: string;
  /** The default one, renamed. */
  readonly isDefault?: boolean;
}

const environment = (
  id: string,
  claudes: ReadonlyArray<Claude>,
  loaded = true,
): ProvidersEnvironment => {
  const instances = claudes.map(({ auth, name, isDefault = name === undefined }) => ({
    instanceId: isDefault ? "claudeAgent" : `claude_${name}`,
    name,
    auth,
  }));
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    machine: "server",
    online: true,
    canManage: true,
    canWriteSettings: true,
    config: loaded
      ? ({
          environment: { label: id, capabilities: {} },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: Object.fromEntries([
              ["codex", { driver: "codex", enabled: false }],
              ...instances.map(({ instanceId, name }) => [
                instanceId,
                { driver: "claudeAgent", enabled: true, displayName: name },
              ]),
            ]) as unknown as Record<string, ProviderInstanceConfig>,
          },
        } as unknown as ProvidersEnvironment["config"])
      : null,
    providers: instances.map(
      ({ instanceId, auth }) =>
        ({
          instanceId,
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated", ...auth },
        }) as unknown as ServerProvider,
    ),
  };
};
const maya = { email: "maya@example.com", workspaceId: "personal" };
const work = { email: "maya@example.com", workspaceId: "work" };
const signedOut: Auth = { status: "unauthenticated" };

/** Each Claude row's name, its cells' states, and the place that tells it from a namesake. */
const claudeRows = (environments: ReadonlyArray<ProvidersEnvironment>) =>
  buildProviderRows(environments, [], null)
    .filter(({ driver }) => driver === "claudeAgent")
    .map((row) =>
      [
        row.detail === undefined ? row.name : `${row.name} (${row.detail})`,
        ...environments.map(
          ({ environmentId }) => row.states.get(environmentId)?.kind ?? "missing",
        ),
      ].join(" | "),
    );

describe("provider accounts across environments", () => {
  it("shares a row only when nothing says the accounts differ", () => {
    expect(
      claudeRows([
        environment("mac", [{ auth: maya }]),
        environment("mini", [{ auth: { email: "Maya@example.com" } }]),
        environment("box", [{ auth: signedOut }]),
      ]),
    ).toEqual(["Claude | on | on | sign-in"]);
    // One email in two workspaces is two accounts, and a signed-out one could be either.
    expect(
      claudeRows([
        environment("mac", [{ auth: maya }]),
        environment("mini", [{ auth: work }]),
        environment("box", [{ auth: signedOut }]),
      ]),
    ).toEqual([
      "Claude (box) | none | none | sign-in",
      "Claude (mac) | on | none | none",
      "Claude (mini) | none | on | none",
    ]);
    // An endpoint that couldn't be read fits one account, or either of two that differ by it.
    const proxied = { ...maya, endpoint: "https://proxy.example.com" };
    const unread = { ...maya, endpointUnknown: true };
    expect(
      claudeRows([
        environment("mac", [{ auth: unread }]),
        environment("mini", [{ auth: proxied }]),
      ]),
    ).toEqual(["Claude | on | on"]);
    // Fuller in another part than the accounts it could be, in either order.
    const byEmail = (endpoint: string) => ({ auth: { email: maya.email, endpoint } });
    for (const [left, right] of [
      ["https://p.example.com", "https://q.example.com"],
      ["https://q.example.com", "https://p.example.com"],
    ] as const) {
      expect(
        claudeRows([
          environment("mac", [{ auth: unread }]),
          environment("mini", [byEmail(left)]),
          environment("box", [byEmail(right)]),
        ]).toSorted(),
      ).toEqual([
        "Claude (box) | none | none | on",
        "Claude (mac) | on | none | none",
        "Claude (mini) | none | on | none",
      ]);
    }
  });

  it("matches added accounts by name and account", () => {
    expect(
      claudeRows([
        environment("mac", [{ auth: maya }, { auth: work, name: "Work" }]),
        environment("mini", [{ auth: maya }, { auth: work, name: "work" }]),
        environment("box", [{ auth: maya }, { auth: maya, name: "Work" }]),
        environment("slow", [], false),
      ]),
    ).toEqual([
      "Claude | on | on | on | unknown",
      "Claude · Work (mac, mini) | on | on | none | unknown",
      "Claude · Work (box) | none | none | on | unknown",
    ]);
    // Default ones share a row under any name; an added one only when all of them have its name.
    const instances = [
      environment("mac", [{ auth: maya, name: "Alpha", isDefault: true }]),
      environment("mini", [{ auth: maya, name: "Beta", isDefault: true }]),
      environment("box", [{ auth: maya, name: "Alpha" }]),
    ];
    for (const environments of [instances, instances.toReversed()]) {
      const rows = buildProviderRows(environments, [], null);
      expect(
        rows
          .filter(({ driver }) => driver === "claudeAgent")
          .map(({ added }) => [...added].toSorted())
          .toSorted(),
      ).toContainEqual(["mac", "mini"]);
    }
    // Signed out, the added one goes by name alone, and still doesn't fit both of them.
    expect(
      claudeRows([
        ...instances.slice(0, 2),
        environment("box", [{ auth: signedOut, name: "Alpha" }]),
      ]),
    ).toContain("Claude · Alpha (mac, mini) | on | on | none");
  });

  it("keeps an open page on its account while environments drop out in turn", () => {
    const offline = (id: string) => ({ ...environment(id, [], false), online: false });
    const mac = environment("mac", [{ auth: maya }]);
    const mini = environment("mini", [{ auth: maya }]);
    const rowsOf = (...environments: ProvidersEnvironment[]) =>
      buildProviderRows(environments, [], null).filter(({ driver }) => driver === "claudeAgent");
    let page = openProviderPage(rowsOf(mac, mini)[0]!.keys);
    const visit = (...environments: ProvidersEnvironment[]) => {
      const found = findProviderRow(rowsOf(...environments), page);
      page = found.page;
      return found.row?.cells.map((cell) => cell.environment.label) ?? null;
    };

    // Its first environment can be gone before the page first shows.
    expect(visit(offline("mac"), mini)).toEqual(["mini"]);
    expect(visit(mac, mini)).toEqual(["mac", "mini"]);
    expect(visit(offline("mac"), offline("mini"))).toBeNull();
    expect(visit(mac, offline("mini"))).toEqual(["mac"]);
    // Signed in to another account there meanwhile, it is no longer this page's.
    expect(visit(offline("mac"), environment("mini", [{ auth: work }]))).toBeNull();
    expect(visit(mac, environment("mini", [{ auth: work }]))).toEqual(["mac"]);

    // With names that only fit while signed in, one signing out and in as someone else leaves the
    // other, and signing back in brings it back.
    const alpha = (auth: Auth) => environment("mac", [{ auth, name: "Alpha", isDefault: true }]);
    const beta = environment("mini", [{ auth: maya, name: "Beta", isDefault: true }]);
    page = openProviderPage(rowsOf(alpha(maya), beta)[0]!.keys);
    expect(visit(alpha(maya), beta)).toEqual(["mac", "mini"]);
    expect(visit(alpha(signedOut), beta)).toEqual(["mini"]);
    expect(visit(alpha(work), beta)).toEqual(["mini"]);
    expect(visit(alpha(signedOut), offline("mini"))).toBeNull();
    expect(visit(alpha(maya), offline("mini"))).toEqual(["mac"]);

    // Opened while the endpoint couldn't be read, it learns it and then holds on to it.
    const endpoint = "https://proxy.example.com";
    const unread = environment("mac", [{ auth: { ...maya, endpointUnknown: true } }]);
    page = openProviderPage(rowsOf(unread)[0]!.keys);
    expect(visit(unread)).toEqual(["mac"]);
    expect(visit(environment("mac", [{ auth: { ...maya, endpoint } }]))).toEqual(["mac"]);
    expect(visit(unread)).toEqual(["mac"]);
    expect(visit(mac)).toBeNull();
  });

  it("labels a local ACP row only when a non-local row shares its displayed name", () => {
    const env: ProvidersEnvironment = {
      environmentId: EnvironmentId.make("mac"),
      label: "mac",
      machine: "server",
      online: true,
      canManage: true,
      canWriteSettings: true,
      config: {
        environment: { label: "mac", capabilities: {} },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            codex: { driver: "codex", enabled: false },
            claudeAgent: { driver: "claudeAgent", enabled: true },
            claude_work: { driver: "claudeAgent", enabled: true, displayName: "Work" },
            "acp-local-match": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Alpha Agent",
              config: { source: "local", commandPath: "/usr/local/bin/alpha" },
            },
            "acp-registry-match": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "alpha agent",
              config: { agentId: "alpha-agent" },
            },
            "acp-local-unique": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Unique Local",
              config: { source: "local", commandPath: "/usr/local/bin/unique" },
            },
            "acp-local-twin-1": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Twin Local",
              config: { source: "local", commandPath: "/usr/local/bin/twin1" },
            },
            "acp-local-twin-2": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Twin Local",
              config: { source: "local", commandPath: "/usr/local/bin/twin2" },
            },
            "acp-local-builtin": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Claude",
              config: { source: "local", commandPath: "/usr/local/bin/local-claude" },
            },
            "acp-local-grid-alias": {
              driver: "acpRegistry",
              enabled: true,
              displayName: "Work",
              config: { source: "local", commandPath: "/usr/local/bin/work" },
            },
          } as unknown as Record<string, ProviderInstanceConfig>,
        },
      } as unknown as ProvidersEnvironment["config"],
      providers: [],
    };

    const acpRows = buildProviderRows([env], [], null)
      .filter(({ driver }) => driver === "acpRegistry")
      .map(({ name, subtitle, grid }) => ({ name, subtitle, grid }));
    expect(acpRows).toEqual([
      {
        name: "Alpha Agent",
        subtitle: "Local command",
        grid: { name: "Alpha Agent", detail: "Local command" },
      },
      { name: "Unique Local", subtitle: undefined, grid: undefined },
      { name: "Twin Local", subtitle: undefined, grid: undefined },
      { name: "Twin Local", subtitle: undefined, grid: undefined },
      {
        name: "Claude",
        subtitle: "Local command",
        grid: { name: "Claude", detail: "Local command" },
      },
      { name: "Work", subtitle: "Local command", grid: { name: "Work", detail: "Local command" } },
      { name: "alpha agent", subtitle: undefined, grid: undefined },
    ]);

    // Multi-environment narrow phone rows keep the trailing environment label alongside `subtitle`.
    const multiEnv = [env, environment("mini", [])];
    const alphaOnMac = buildProviderRows(multiEnv, [], null).find(
      ({ driver, name }) => driver === "acpRegistry" && name === "Alpha Agent",
    );
    expect(alphaOnMac?.subtitle).toBe("Local command");
    expect(matrixCount(alphaOnMac!, multiEnv)).toBe("mac");

    const german = ((value: unknown) =>
      value === "Local command" ? "Lokaler Befehl" : mSource(value as never)) as M;
    const localized = buildProviderRows([env], [], null, german)
      .filter(({ driver }) => driver === "acpRegistry")
      .find(({ name }) => name === "Alpha Agent");
    expect(localized?.name).toBe("Alpha Agent");
    expect(localized?.subtitle).toBe("Lokaler Befehl");
    expect(localized?.grid).toEqual({ name: "Alpha Agent", detail: "Lokaler Befehl" });
  });
});
