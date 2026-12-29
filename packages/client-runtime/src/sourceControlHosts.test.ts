import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { SourceControlDiscoveryResult } from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  type SourceControlEnvironment,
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
