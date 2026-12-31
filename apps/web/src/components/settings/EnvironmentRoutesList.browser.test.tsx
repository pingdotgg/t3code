import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  RelayConnectionTarget,
  mergeLearnedRoutes,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePreparedConnection: (() => Option.none()) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const LAN = direct("lan", "http://192.168.1.10:3773/");

function routesList(routes: ReadonlyArray<ConnectionRoute>) {
  const [first, ...rest] = routes;
  const entry: ConnectionCatalogEntry = {
    target: first!.target,
    profile: first!.profile,
    alternateRoutes: rest,
    enabled: true,
  };
  const environment: EnvironmentPresentation = {
    environmentId: ENVIRONMENT_ID,
    label: "Desk",
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry,
    connection: { phase: "available", error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  };
  return <EnvironmentRoutesList environment={environment} onAddRoute={() => undefined} />;
}

it("does not offer to remove the only route a found-automatically route depends on", async () => {
  const paired: ConnectionCatalogEntry = {
    target: LAN.target,
    profile: LAN.profile,
    alternateRoutes: [],
    enabled: true,
  };
  const learned = mergeLearnedRoutes({
    entry: paired,
    activeRoute: LAN,
    reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/", kind: "tailnet" }],
    allowInsecure: true,
  })!;
  await using screen = await render(routesList(learned));
  await expect.element(screen.getByText(/found automatically/)).toBeVisible();

  expect(screen.getByRole("button", { name: "Remove LAN route" }).elements()).toHaveLength(0);
});

it("does not show a duplicate found-automatically route for a saved address with different casing or default port", async () => {
  const savedDirect = direct("saved-tailnet", "https://BOX.TS.NET:443/");
  const relay: ConnectionRoute = {
    target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
    profile: Option.none(),
  };
  const paired: ConnectionCatalogEntry = {
    target: savedDirect.target,
    profile: savedDirect.profile,
    alternateRoutes: [relay],
    enabled: true,
  };
  const merged = mergeLearnedRoutes({
    entry: paired,
    activeRoute: relay,
    reported: [{ httpBaseUrl: "https://box.ts.net/", kind: "tailnet" }],
    allowInsecure: true,
  });
  await using screen = await render(routesList(merged ?? [savedDirect, relay]));

  await expect.element(screen.getByText("https://BOX.TS.NET:443/")).toBeVisible();
  expect(screen.getByText(/found automatically/).elements()).toHaveLength(0);
  expect(screen.getByRole("listitem").elements()).toHaveLength(2);
});
