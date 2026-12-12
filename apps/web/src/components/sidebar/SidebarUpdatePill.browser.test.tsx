import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { SidebarDesktopUpdateBanner, SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });

  it("names the app update and its age while other machines have updates", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T22:30:00Z"));
    setup(
      {
        ...nightlyUpdate([{ ...RELEASE_NOTES[0]!, releasedAt: "2026-12-01T17:25:38.754Z" }]),
        status: "downloaded",
        downloadedVersion: "0.0.50-nightly.2",
      },
      { hasUpdates: true },
    );
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();

    await expect.element(page.getByText("Update ready to install")).toBeVisible();
    await expect.element(page.getByText("0.0.50-nightly.2 · 5h ago")).toBeVisible();
    expect(releaseNotes()?.textContent).not.toContain("Update everything");
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "T3 Code" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("shows skipped remote servers before a desktop update when every remote is skipped", async () => {
    // useUpdateEverything reports no updates when every outdated remote lands in `skipped`.
    setup(nightlyUpdate([]), {
      hasUpdates: false,
      rows: [
        {
          environmentId: null,
          label: "This Mac",
          app: "this-app",
          skipped: null,
          providers: [],
        },
        {
          environmentId: null,
          label: "codespaces-123ad6",
          app: null,
          skipped: "on the stable channel",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: /0\.0\.50-nightly\.2/ }));

    await userEvent.click(page.getByRole("button", { name: "1 skipped" }));
    await expect.element(page.getByText("codespaces-123ad6")).toBeVisible();
    await expect.element(page.getByText("on the stable channel")).toBeVisible();
  });

  it("keeps the dialog mounted without losing state on web when updates clear while it is open", async () => {
    const skippedRow: UpdateEverythingRow = {
      environmentId: null,
      label: "Remote box",
      app: null,
      skipped: "not connected",
      providers: [],
    };
    setup(null, {
      isElectron: false,
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Local server",
          app: null,
          skipped: null,
          providers: ["Codex"],
        },
        skippedRow,
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Update 1 machine?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "1 skipped" }));
    await expect.element(page.getByText("Remote box")).toBeVisible();

    await act(() => {
      mocks.hasUpdates = false;
      mocks.rows = [skippedRow];
      mocks.notify();
    });

    await expect
      .element(screen.getByRole("button", { name: "Update everything" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("Remote box")).toBeVisible();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });
});

describe("SidebarDesktopUpdateBanner", () => {
  it("downloads and installs an available update in a single click", async () => {
    const available: DesktopUpdateState = {
      ...nightlyUpdate([]),
      channel: "latest",
      currentVersion: "0.1.13",
      availableVersion: "0.1.14",
    };
    const downloaded: DesktopUpdateState = {
      ...available,
      status: "downloaded",
      downloadedVersion: "0.1.14",
      downloadPercent: 100,
    };
    const downloadUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      state: downloaded,
    }));
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      state: downloaded,
    }));
    const onUpdateState = vi.fn(() => () => {});
    using _bridge = stubGlobal("desktopBridge", {
      downloadUpdate,
      installUpdate,
      onUpdateState,
    });

    setup(available);
    await using screen = await render(<SidebarDesktopUpdateBanner />);

    const button = screen.getByRole("button", { name: /Update available/ });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await vi.waitFor(() => expect(downloadUpdate).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledOnce());
  });
});
