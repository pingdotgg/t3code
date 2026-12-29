import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import type {
  ExternalBrowserHostSummary,
  ExternalBrowserOfflineHost,
} from "@t3tools/contracts/externalBrowser";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  ExternalBrowserInstallMenuView,
  OtherWaysToPair,
  YourBrowsersView,
} from "./ExternalBrowserSettings";
import { groupBrowsers, type PairingEnvironment } from "./PairBrowserDialog";

describe("ExternalBrowserInstallMenuView", () => {
  it("gives a remote environment a command to run on the browser's machine", async () => {
    const onInstall = vi.fn();
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="https://devbox.tailnet.ts.net:3773"
        canInstall
        onInstall={onInstall}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    const copy = screen.getByRole("button", { name: "Copy command" });
    await expect.element(copy).toBeVisible();
    expect(copy.element().parentElement?.textContent).toBe(
      "$curl -fsSL https://devbox.tailnet.ts.net:3773/api/preview/external/extension/install-firefox.sh | sh",
    );
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("sends Safari to its settings when the Mac app carries the extension", async () => {
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local
        httpBaseUrl="http://127.0.0.1:3773"
        canInstall
        onInstall={async () => ({
          status: "installed",
          directory: "/Applications/T3 Code.app/Contents/PlugIns/T3SafariExtension.appex",
          inApp: true,
        })}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Safari" }));

    await expect
      .element(screen.getByText(/^Open Safari > Settings > Extensions and turn on T3 Code\./))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });

  it("offers no command to pipe into a shell over an unencrypted connection", async () => {
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="http://192.168.1.20:3773"
        canInstall
        onInstall={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    await expect.element(screen.getByRole("link", { name: "Download the .zip" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });
});

const local = EnvironmentId.make("env-local");
const nucbox = EnvironmentId.make("env-nucbox");
const cups = EnvironmentId.make("env-cups");

const source = (id: InstalledBrowser["id"], name: string): InstalledBrowser => ({ id, name });

const host = (
  clientId: string,
  fields: Partial<ExternalBrowserHostSummary> = {},
): ExternalBrowserHostSummary => ({
  clientId,
  sessionId: `session-${clientId}`,
  label: "Helium",
  browserName: "Helium",
  os: "macOS",
  loopbackShared: false,
  connectedAt: "2026-12-14T00:00:00.000Z",
  tabs: [],
  pendingApprovals: [],
  ...fields,
});

const environments: ReadonlyArray<PairingEnvironment> = [
  {
    environmentId: local,
    label: "Julius's MacBook Pro",
    local: true,
    blocked: null,
    canRevoke: true,
  },
  { environmentId: nucbox, label: "nucbox-1", local: false, blocked: null, canRevoke: true },
  { environmentId: cups, label: "cups", local: false, blocked: null, canRevoke: true },
];

const laptop = {
  label: "Work laptop",
  browserName: "Chrome",
  os: "Windows",
  instanceId: "chrome-laptop",
};

const browsers = groupBrowsers(
  [source("helium", "Helium"), source("safari", "Safari")],
  [
    {
      environmentId: local,
      local: true,
      hosts: [host("a", { loopbackShared: true, instanceId: "helium-here" })],
    },
    {
      environmentId: nucbox,
      local: false,
      // Away from its own computer, Helium can only say it is Chrome.
      hosts: [host("b", { browserName: "Chrome", instanceId: "helium-here" }), host("c", laptop)],
    },
    { environmentId: cups, local: false, hosts: [host("d", laptop)] },
  ],
);

const offline = (
  clientId: string,
  browserName: string,
  lastSeenAt: string,
): ExternalBrowserOfflineHost => ({
  clientId,
  sessionId: `session-${clientId}`,
  label: `${browserName} on macOS`,
  browserName,
  os: "macOS",
  loopbackShared: true,
  lastSeenAt,
});

function renderView(
  props: {
    readonly onDisconnect?: () => Promise<void>;
    readonly browsers?: ReturnType<typeof groupBrowsers>;
  } = {},
) {
  return render(
    <YourBrowsersView
      browsers={props.browsers ?? browsers}
      environments={environments}
      launchable
      loading={false}
      canInstall
      onInstall={vi.fn()}
      onPair={vi.fn()}
      onDisconnect={props.onDisconnect ?? vi.fn()}
      renderPairingLink={() => <button type="button">Copy pairing link</button>}
      renderOtherWays={() => null}
    />,
  );
}

describe("YourBrowsersView", () => {
  it("lists each browser once, with this computer's and every environment's connections", async () => {
    await using screen = await renderView();

    const rows = screen.getByRole("list", { name: "Your browsers" }).getByRole("listitem");
    await expect
      .element(rows.nth(0))
      .toMatchTextContent("Connected to Julius's MacBook Pro and 1 more");
    await expect.element(rows.nth(1)).toMatchTextContent("Safari");
    await expect.element(rows.nth(1)).toMatchTextContent("Not paired yet.");
    await expect.element(rows.nth(2)).toMatchTextContent("Chrome· Work laptop");
    await expect.element(rows.nth(2)).toMatchTextContent("Connected to nucbox-1 and 1 more");
    expect(rows.elements()).toHaveLength(3);
  });

  it("manages a browser's environments in its dialog", async () => {
    const onDisconnect = vi.fn(async () => {});
    await using screen = await renderView({ onDisconnect });

    await userEvent.click(screen.getByRole("button", { name: "Manage" }).first());
    const dialog = page.getByRole("dialog", { name: "Manage Helium" });
    const rows = dialog.getByRole("list", { name: "Environments" }).getByRole("listitem");
    expect(rows.elements()).toHaveLength(3);
    await expect.element(rows.nth(2)).toMatchTextContent("cups");
    // Already paired somewhere, so another environment is the user's pick, not a default.
    await expect.element(rows.nth(2).getByRole("checkbox")).not.toBeChecked();

    await userEvent.click(rows.nth(1).getByRole("button", { name: "Disconnect" }));
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith({
      environmentId: nucbox,
      host: expect.objectContaining({ clientId: "b" }),
    });
  });

  it("keeps a paired browser that is not running paired, and says when Safari will be back", async () => {
    vi.setSystemTime(new Date("2026-12-14T00:01:00.000Z"));
    const onDisconnect = vi.fn(async () => {});
    const closed = offline("h", "Helium", "2026-12-01T00:00:00.000Z");
    await using screen = await renderView({
      onDisconnect,
      browsers: groupBrowsers(
        [source("helium", "Helium"), source("safari", "Safari")],
        [
          {
            environmentId: local,
            local: true,
            hosts: [],
            offline: [closed, offline("s", "Safari", "2026-12-14T00:00:30.000Z")],
          },
        ],
      ),
    });

    const rows = screen.getByRole("list", { name: "Your browsers" }).getByRole("listitem");
    await expect.element(rows.nth(0)).toMatchTextContent("Paired · not running");
    await expect.element(rows.nth(1)).toMatchTextContent("SafariBeta");
    await expect.element(rows.nth(1)).toMatchTextContent("Paired · reconnects within a minute");

    await userEvent.click(rows.nth(0).getByRole("button", { name: "Manage" }));
    const dialog = page.getByRole("dialog", { name: "Manage Helium" });
    const environmentRows = dialog
      .getByRole("list", { name: "Environments" })
      .getByRole("listitem");
    await expect.element(environmentRows.nth(0)).toMatchTextContent("Paired · not running");
    await userEvent.click(environmentRows.nth(0).getByRole("button", { name: "Disconnect" }));
    expect(onDisconnect).toHaveBeenCalledWith({ environmentId: local, host: closed });
    vi.useRealTimers();
  });

  it("offers a pairing link per environment for a browser on another machine", async () => {
    await using screen = await renderView();

    await userEvent.click(screen.getByRole("button", { name: "Manage" }).last());
    const dialog = page.getByRole("dialog", { name: "Manage Chrome · Work laptop" });
    const rows = dialog.getByRole("list", { name: "Environments" }).getByRole("listitem");
    await expect
      .element(rows.nth(0).getByRole("button", { name: "Copy pairing link" }))
      .toBeVisible();
    await expect.element(rows.nth(1).getByRole("button", { name: "Disconnect" })).toBeVisible();
  });
});

it("tells browsers apart by their own id, and an installed one by its product", () => {
  const named = { browserName: "Work", label: "Work on macOS" };
  const rows = groupBrowsers(
    [source("chrome", "Chrome"), source("firefox", "Firefox")],
    [
      {
        environmentId: local,
        local: true,
        hosts: [
          host("work", {
            ...named,
            loopbackShared: true,
            productName: "Google Chrome",
            instanceId: "1",
          }),
        ],
      },
      {
        environmentId: nucbox,
        local: false,
        hosts: [
          host("work-there", { ...named, productName: "Chrome", instanceId: "1" }),
          // Other computers' browsers, which only look like the ones here.
          host("twin", { ...named, productName: "Chrome", instanceId: "2" }),
          host("firefox", { browserName: "Firefox", productName: "Firefox", instanceId: "3" }),
        ],
      },
    ],
  );
  expect(
    rows.map((row) => [row.name, row.source?.id, row.connections.map(({ host }) => host.clientId)]),
  ).toEqual([
    ["Chrome", "chrome", ["work", "work-there"]],
    ["Firefox", "firefox", []],
    ["Work", undefined, ["twin"]],
    ["Firefox", undefined, ["firefox"]],
  ]);
});

describe("OtherWaysToPair", () => {
  it("offers the manual ways for one picked environment", async () => {
    await using screen = await render(<OtherWaysToPair environments={environments} defaultOpen />);

    await expect
      .element(screen.getByRole("combobox", { name: "Environment to pair with" }))
      .toMatchTextContent("Julius's MacBook Pro");
    await expect.element(screen.getByRole("button", { name: "Install extension" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Pair a browser" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy pairing link" })).toBeVisible();
  });

  it("says why an environment cannot be paired, and still installs the extension", async () => {
    const blocked = "Not available over T3 Connect yet.";
    await using screen = await render(
      <OtherWaysToPair environments={[{ ...environments[1]!, blocked }]} defaultOpen />,
    );

    await expect.element(screen.getByText(blocked)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Install extension" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Pair a browser" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Copy pairing link" }).query()).toBeNull();
  });
});
