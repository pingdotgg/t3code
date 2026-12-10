import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  RelayConnectionTarget,
  mergeLearnedRoutes,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { userEvent } from "vite-plus/test/browser";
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

function routesList(
  routes: ReadonlyArray<ConnectionRoute>,
  options?: {
    readonly connectNotLinked?: boolean;
    readonly onAddRoute?: (address?: string | null) => void;
  },
) {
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
  return (
    <EnvironmentRoutesList
      environment={environment}
      {...(options?.connectNotLinked !== undefined
        ? { connectNotLinked: options.connectNotLinked }
        : {})}
      onAddRoute={options?.onAddRoute ?? (() => undefined)}
    />
  );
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
  expect(screen.getByText(/signs in via T3 Connect/).elements()).toHaveLength(0);

  expect(screen.getByRole("button", { name: "Remove LAN route" }).elements()).toHaveLength(0);
});

it("labels T3 Connect-found routes and offers Pair with code when not_linked", async () => {
  const relay: ConnectionRoute = {
    target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
    profile: Option.none(),
  };
  const learned = mergeLearnedRoutes({
    entry: { target: relay.target, profile: relay.profile, alternateRoutes: [], enabled: true },
    activeRoute: relay,
    reported: [
      { httpBaseUrl: "http://100.64.1.2:3773/", kind: "tailnet" },
      { httpBaseUrl: "http://192.168.1.10:3773/", kind: "lan" },
    ],
    allowInsecure: true,
  })!;
  const onAddRoute = vi.fn<(address?: string | null) => void>();

  await using screen = await render(routesList(learned, { connectNotLinked: false, onAddRoute }));
  await expect
    .element(
      screen.getByText("http://100.64.1.2:3773/ · found automatically · signs in via T3 Connect"),
    )
    .toBeVisible();
  expect(screen.getByRole("button", { name: "Pair with code" }).elements()).toHaveLength(0);

  await screen.rerender(routesList(learned, { connectNotLinked: true, onAddRoute }));
  const pairButtons = screen.getByRole("button", { name: "Pair with code" }).elements();
  expect(pairButtons).toHaveLength(2);

  // Learned order puts LAN first, Tailscale second; click Tailscale's recovery button.
  await userEvent.click(pairButtons[1]!);
  expect(onAddRoute).toHaveBeenCalledWith("http://100.64.1.2:3773/");

  await userEvent.click(screen.getByRole("button", { name: "Add route" }));
  expect(onAddRoute).toHaveBeenLastCalledWith();
});
