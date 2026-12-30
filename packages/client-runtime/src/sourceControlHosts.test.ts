import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  sourceControlDefinitionOn,
  type SourceControlEnvironment,
  sourceControlHostMatrixRow,
  sourceControlHostRows,
  sourceControlHostStatus,
} from "./sourceControlHosts.ts";

const environment = (id: string) =>
  ({
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
  }) as SourceControlEnvironment;

const github = (account: string | null) =>
  AsyncResult.success({
    versionControlSystems: [],
    sourceControlProviders: [
      {
        kind: "github",
        label: "GitHub",
        status: "available",
        auth: {
          status: account === null ? "unauthenticated" : "authenticated",
          account: Option.fromNullishOr(account),
        },
      },
    ],
  } as unknown as SourceControlDiscoveryResult);

it("lists a provider once and names the environment that differs", () => {
  const environments = ["laptop", "server", "studio"].map(environment);
  const status = (...accounts: Array<string | null>) => {
    const rows = sourceControlHostRows(
      environments,
      new Map(
        environments.map(({ environmentId }, index) => [environmentId, github(accounts[index]!)]),
      ),
    );
    expect(rows).toHaveLength(1);
    return sourceControlHostStatus(rows[0]!, mSource);
  };
  expect(status("me", "me", "me")).toBe("Signed in as me");
  expect(status("me", "me", "work")).toBe("Signed in");
  expect(status("me", null, "me")).toBe("Mixed · not signed in on server");
  expect(status(null, null, "me")).toBe("Mixed · signed in on studio");
});

it("keeps the two Bitbuckets apart and together when an older server knows only one", () => {
  const [old, current] = ["old", "current"].map(environment);
  const listing = (...kinds: ReadonlyArray<readonly [kind: string, label: string]>) =>
    AsyncResult.success({
      versionControlSystems: [],
      sourceControlProviders: kinds.map(([kind, label]) => ({
        kind,
        label,
        status: "available",
        auth: { status: "unauthenticated", account: Option.none() },
      })),
    } as unknown as SourceControlDiscoveryResult);
  const rows = sourceControlHostRows(
    [old!, current!],
    new Map([
      [
        old!.environmentId,
        listing(["custom", "Custom"], ["bitbucket", "Bitbucket"], ["azure-devops", "Azure DevOps"]),
      ],
      [current!.environmentId, listing(["bitbucket-data-center", "Bitbucket Data Center"])],
    ]),
  );
  expect(rows.map(({ label }) => label)).toEqual([
    "Bitbucket Cloud",
    "Bitbucket Data Center",
    "Azure DevOps",
    "Custom",
  ]);
  expect(sourceControlHostMatrixRow(rows[1]!).grid).toEqual({
    name: "Bitbucket",
    detail: "Data Center",
  });
});

it("offers no organization token form to a server that would keep the token in plain text", () => {
  const azure = SourceControlProviderKind.make("azure-devops");
  const github = SourceControlProviderKind.make("github");
  const older = { capabilities: { repositoryIdentity: true } };
  expect(sourceControlDefinitionOn(azure, older)).not.toHaveProperty("credentials");
  expect(sourceControlDefinitionOn(azure, older)).not.toHaveProperty("settings");
  expect(sourceControlDefinitionOn(github, older)).toHaveProperty("credentials");
  const current = {
    capabilities: { ...older.capabilities, sourceControlOrganizationTokens: true },
  };
  expect(sourceControlDefinitionOn(azure, current)).toHaveProperty("credentials");
});
