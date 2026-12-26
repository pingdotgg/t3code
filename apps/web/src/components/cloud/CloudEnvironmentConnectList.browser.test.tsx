import { RegistryProvider } from "@effect/atom-react";
import { RelayEnvironmentConnectNotAuthorizedError } from "@t3tools/contracts/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { page } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { relayEnvironmentDiscovery } from "~/state/relay";

import {
  CloudEnvironmentConnectRows,
  type SavedCloudEnvironmentConnection,
} from "./CloudEnvironmentConnectList";

const HOST = EnvironmentId.make("publish-only-host");

it("does not offer a T3 Connect route to a saved host that only publishes activity", async () => {
  const discovery = {
    environments: new Map([
      [
        HOST,
        {
          environment: {
            environmentId: HOST,
            label: "Build server",
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              providerKind: "manual" as const,
            },
            linkedAt: "2026-12-26T00:00:00.000Z",
          },
          availability: "error" as const,
          status: Option.none(),
          error: Option.some(
            new RelayEnvironmentConnectNotAuthorizedError({
              code: "environment_connect_not_authorized",
              reason: "endpoint_provider_not_managed",
              traceId: "trace-publish-only",
            }),
          ),
        },
      ],
    ]),
    refreshing: false,
    offline: false,
    listed: true,
    error: Option.none(),
  };
  const savedOverTailscale = {
    environmentId: HOST,
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "tailscale" } },
    connection: { phase: "connected", error: null, traceId: null },
    relayManaged: false,
  } as unknown as SavedCloudEnvironmentConnection;

  await using _screen = await render(
    <RegistryProvider initialValues={[[relayEnvironmentDiscovery.stateValueAtom, discovery]]}>
      <p>Environments</p>
      <CloudEnvironmentConnectRows
        primaryEnvironmentId={null}
        savedEnvironments={[savedOverTailscale]}
      />
    </RegistryProvider>,
  );

  await expect.element(page.getByText("Environments")).toBeInTheDocument();
  expect(page.getByRole("button", { name: "Add route" }).query()).toBeNull();
  expect(page.getByText(/cannot accept connections/).query()).toBeNull();
});
