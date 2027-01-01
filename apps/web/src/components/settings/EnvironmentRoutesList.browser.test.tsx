import "~/index.css";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  mergeLearnedRoutes,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePreparedConnection: (() => Option.none()) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: vi.fn() as never,
}));

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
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

const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const OTHER = direct("other", "https://desk.example.com/");

it.each([
  { change: "active removed", routes: [LAN, OTHER], first: "LAN" },
  { change: "target removed", routes: [TAILNET, OTHER], first: "Tailscale HTTPS" },
  { change: "order changed", routes: [OTHER, TAILNET, LAN], first: "desk.example.com" },
  { change: "unchanged", routes: [LAN, TAILNET, OTHER], first: "Tailscale HTTPS" },
])("handles a keyboard drop after discovery ($change)", async ({ change, routes, first }) => {
  const command = vi.fn(async () => ({ _tag: "Success" }));
  vi.mocked(useAtomCommand).mockReturnValue(command as never);
  await using screen = await render(routesList([LAN, TAILNET, OTHER]));
  const handle = screen.getByRole("button", { name: /Reorder .*position 2/ });
  (handle.element() as HTMLButtonElement).focus();
  await userEvent.keyboard(" ");
  await expect.element(handle).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(page.getByText(/moved over droppable area lan/)).toBeInTheDocument();

  await screen.rerender(routesList(routes));
  await userEvent.keyboard(" ");

  if (change === "unchanged") {
    expect(command).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENVIRONMENT_ID,
      routeIds: ["tailnet", "lan", "other"],
    });
  } else {
    expect(command).not.toHaveBeenCalled();
  }
  await expect
    .element(screen.getByRole("button", { name: `Reorder ${first}, position 1` }))
    .toBeVisible();
});

it("does not drop LAN onto the route that replaces its target under a stationary pointer", async () => {
  const command = vi.fn(async () => ({ _tag: "Success" }));
  vi.mocked(useAtomCommand).mockReturnValue(command as never);
  await using screen = await render(routesList([LAN, TAILNET, OTHER]));
  const handle = screen.getByRole("button", { name: "Reorder LAN, position 1" });
  const startDrag = async () => {
    const node = handle.element();
    const { x, y } = node.getBoundingClientRect();
    const targetY = screen
      .getByRole("button", { name: /Reorder .*position 2/ })
      .element()
      .getBoundingClientRect().y;
    const pointer = (type: string, clientY: number) =>
      node.dispatchEvent(
        new PointerEvent(type, { bubbles: true, isPrimary: true, clientX: x, clientY }),
      );
    pointer("pointerdown", y);
    pointer("pointermove", y + 6);
    await expect.element(handle).toHaveAttribute("aria-pressed", "true");
    pointer("pointermove", targetY);
    return () => pointer("pointerup", targetY);
  };

  const drop = await startDrag();
  await expect.element(page.getByText(/moved over droppable area tailnet/)).toBeInTheDocument();
  await screen.rerender(routesList([LAN, OTHER]));
  await expect.element(page.getByText(/moved over droppable area other/)).toBeInTheDocument();
  drop();
  await expect.element(handle).not.toHaveAttribute("aria-pressed", "true");
  expect(command).not.toHaveBeenCalled();
  await expect.element(handle).toBeVisible();

  const retry = await startDrag();
  await expect.element(page.getByText(/moved over droppable area other/)).toBeInTheDocument();
  retry();
  await expect
    .element(screen.getByRole("button", { name: "Reorder LAN, position 2" }))
    .toBeVisible();
  expect(command).toHaveBeenCalledExactlyOnceWith({
    environmentId: ENVIRONMENT_ID,
    routeIds: ["other", "lan"],
  });
});
