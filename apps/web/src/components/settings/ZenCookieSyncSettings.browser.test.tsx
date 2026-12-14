import { type BrowserImportSource, type ZenCookieAutoSyncStatus } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import { toastManager } from "../ui/toast";
import { ZenCookieAutoSyncBridge } from "./ZenCookieAutoSyncBridge";
import { ZenCookieSyncSettings } from "./ZenCookieSyncSettings";

const status = (): ZenCookieAutoSyncStatus => ({
  enabled: false,
  syncing: false,
  lastSyncedAt: null,
  lastImported: 0,
  totalSynced: 0,
  lastError: null,
});

const sources = (): ReadonlyArray<BrowserImportSource> => [
  {
    id: "zen",
    name: "Zen",
    profiles: [
      {
        directory: "Profiles/zen.default",
        name: "Personal",
        cookieCount: 3,
        containers: [
          { userContextId: 0, name: "Default" },
          { userContextId: 1, name: "Work" },
        ],
      },
    ],
  },
];

const state = vi.hoisted(() => ({
  zen: { enabled: false, mappings: [] as ReadonlyArray<unknown> },
  policy: undefined as { readonly limits?: { readonly browserCookieImport?: boolean } } | undefined,
  permitted: true,
  updateSettings: vi.fn(),
  configure: vi.fn(() => Promise.resolve()),
  status: vi.fn(() => Promise.resolve(status())),
  listSources: vi.fn(() => Promise.resolve(sources())),
  syncNow: vi.fn(() => Promise.resolve({ imported: 0, totalSynced: 0, skipped: 0, syncedAt: "" })),
}));

vi.mock(import("~/state/managedPolicy"), async (original) => ({
  ...(await original()),
  usePrimaryManagedPolicy: (() => state.policy) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => ({ environmentId: "environment-1" })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.permitted) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector: (settings: unknown) => unknown) =>
    selector({
      timestampFormat: "24-hour",
      browserProfiles: [{ id: "profile-work", name: "Work Browser", kind: "persistent" }],
    })) as never,
  usePrimarySettings: ((selector: (settings: { zenCookieAutoSync: unknown }) => unknown) =>
    selector({ zenCookieAutoSync: state.zen })) as never,
  useUpdatePrimarySettings: (() => state.updateSettings) as never,
}));
vi.mock(
  import("~/components/preview/previewBridge"),
  () =>
    ({
      previewBridge: {
        configureZenCookieAutoSync: state.configure,
        getZenCookieAutoSyncStatus: state.status,
        listBrowserImportSources: state.listSources,
        syncZenCookiesNow: state.syncNow,
      },
    }) as never,
);
vi.mock(
  import("./settingsLayout"),
  () =>
    ({
      SettingsRow: ({
        title,
        description,
        control,
        children,
      }: {
        readonly title: string;
        readonly description?: string;
        readonly control?: unknown;
        readonly children?: unknown;
      }) => (
        <section>
          <h3>{title}</h3>
          {description ? <p>{description}</p> : null}
          {control as never}
          {children as never}
        </section>
      ),
    }) as never,
);
vi.mock(import("./settingsSearch"), async (original) => ({
  ...(await original()),
  useSearchableSetting: (() => (id: string) => ({ id, title: id })) as never,
}));

const reset = () => {
  state.zen = { enabled: false, mappings: [] };
  state.policy = undefined;
  state.permitted = true;
  state.updateSettings.mockClear();
  state.configure.mockReset().mockImplementation(() => Promise.resolve());
  state.status.mockReset().mockImplementation(() => Promise.resolve(status()));
  state.listSources.mockClear();
  state.syncNow
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ imported: 0, totalSynced: 0, skipped: 0, syncedAt: "" }),
    );
};

describe("ZenCookieSyncSettings", () => {
  it("starts off and tells the main process to stop", async () => {
    reset();
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    const toggle = page.getByRole("switch");
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    await vi.waitFor(() =>
      expect(state.configure).toHaveBeenCalledWith(
        expect.objectContaining({ environmentId: "environment-1", enabled: false, mappings: [] }),
      ),
    );
    expect(state.listSources).not.toHaveBeenCalled();
  });

  it("adds a container to profile mapping once enabled", async () => {
    reset();
    state.zen = { enabled: true, mappings: [] };
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    await vi.waitFor(() => expect(state.listSources).toHaveBeenCalled());

    await userEvent.click(page.getByRole("combobox", { name: "Source profile" }));
    await userEvent.click(page.getByRole("option", { name: "Zen · Personal" }));
    await userEvent.click(page.getByRole("combobox", { name: "Container" }));
    await userEvent.click(page.getByRole("option", { name: "Work" }));
    await userEvent.click(page.getByRole("combobox", { name: "Browser profile" }));
    await userEvent.click(page.getByRole("option", { name: "Work Browser" }));
    await userEvent.click(page.getByRole("button", { name: "Add mapping" }));

    expect(state.updateSettings).toHaveBeenCalledWith({
      zenCookieAutoSync: {
        enabled: true,
        mappings: [
          {
            sourceId: "zen",
            sourceProfileDirectory: "Profiles/zen.default",
            sourceContainerId: 1,
            targetProfileId: "profile-work",
          },
        ],
      },
    });
  });

  it("disables writes without the settings write scope", async () => {
    reset();
    state.permitted = false;
    state.zen = { enabled: true, mappings: [] };
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    await expect.element(page.getByRole("switch")).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Add mapping" })).toBeDisabled();
    await expect
      .element(page.getByText("This connection lacks permission to change settings."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("sends the current mappings before syncing now", async () => {
    reset();
    state.zen = {
      enabled: true,
      mappings: [
        {
          sourceId: "zen",
          sourceProfileDirectory: "Profiles/zen.default",
          sourceContainerId: 0,
          targetProfileId: "profile-work",
        },
      ],
    };
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    await vi.waitFor(() => expect(state.configure).toHaveBeenCalled());
    state.configure.mockClear();
    state.syncNow.mockClear();

    using toastAdd = vi.spyOn(toastManager, "add");
    state.syncNow.mockResolvedValueOnce({
      imported: 2,
      totalSynced: 458,
      skipped: 0,
      syncedAt: "2026-12-14T10:00:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:00:00.000Z",
      lastImported: 2,
      totalSynced: 458,
      lastError: null,
    });

    await userEvent.click(page.getByRole("button", { name: "Sync now" }));

    await vi.waitFor(() => expect(state.syncNow).toHaveBeenCalledTimes(1));
    expect(state.configure).toHaveBeenCalledWith({
      environmentId: "environment-1",
      enabled: true,
      mappings: [
        {
          sourceId: "zen",
          sourceProfileDirectory: "Profiles/zen.default",
          sourceContainerId: 0,
          targetProfileId: "profile-work",
        },
      ],
    });
    // The bridge's effect may not have reached the main process yet; Sync now must configure first.
    expect(state.configure.mock.invocationCallOrder[0]).toBeLessThan(
      state.syncNow.mock.invocationCallOrder[0]!,
    );
    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "success",
        title: "2 cookies added or updated",
        description: "458 cookies synced in total",
      }),
    );
    await expect.element(page.getByText(/458 cookies synced/)).toBeVisible();

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 0,
      totalSynced: 458,
      skipped: 1,
      syncedAt: "2026-12-14T10:05:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: null,
    });

    await userEvent.click(page.getByRole("button", { name: "Sync now" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "warning",
        title: "No new or updated cookies",
        description: "458 cookies synced in total · 1 skipped",
      }),
    );

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 0,
      totalSynced: 458,
      skipped: 0,
      syncedAt: "2026-12-14T10:06:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: "Could not read Firefox cookies.",
    });

    await userEvent.click(page.getByRole("button", { name: "Sync now" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "error",
        title: "Cookie sync failed",
        description: "Could not read Firefox cookies.",
      }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not read Firefox cookies.");

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 2,
      totalSynced: 458,
      skipped: 1,
      syncedAt: "2026-12-14T10:07:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: "Work profile unreadable.",
    });

    await userEvent.click(page.getByRole("button", { name: "Sync now" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "warning",
        title: "2 cookies added or updated",
        description: "458 cookies synced in total · 1 skipped · Work profile unreadable.",
      }),
    );
  });

  it("refreshes status after mapping changes and resets when all mappings are removed", async () => {
    reset();
    const firstMapping = {
      sourceId: "zen",
      sourceProfileDirectory: "Profiles/zen.default",
      sourceContainerId: 0,
      targetProfileId: "profile-work",
    };
    const secondMapping = {
      sourceId: "zen",
      sourceProfileDirectory: "Profiles/zen.default",
      sourceContainerId: 1,
      targetProfileId: "profile-work",
    };
    state.zen = { enabled: true, mappings: [firstMapping, secondMapping] };
    state.status.mockResolvedValue({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:00:00.000Z",
      lastImported: 458,
      totalSynced: 458,
      lastError: null,
    });
    await using screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    await expect.element(page.getByText(/458 cookies synced/)).toBeVisible();

    let finishConfigure: (() => void) | undefined;
    state.configure.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishConfigure = resolve;
        }),
    );
    state.status.mockResolvedValue({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:02:00.000Z",
      lastImported: 300,
      totalSynced: 300,
      lastError: null,
    });

    state.zen = { enabled: true, mappings: [firstMapping] };
    await screen.rerender(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );
    await vi.waitFor(() => expect(finishConfigure).toBeDefined());
    // Wait until the bridge's configure finishes before reading the updated count.
    await expect.element(page.getByText(/458 cookies synced/)).toBeVisible();

    finishConfigure!();
    await expect.element(page.getByText(/300 cookies synced/)).toBeVisible();

    state.zen = { enabled: true, mappings: [] };
    await screen.rerender(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );
    await expect.element(page.getByText("Not synced yet")).toBeVisible();
  });

  it("renders Chinese incremental and total synced counts", async () => {
    reset();
    state.zen = {
      enabled: true,
      mappings: [
        {
          sourceId: "zen",
          sourceProfileDirectory: "Profiles/zen.default",
          sourceContainerId: 0,
          targetProfileId: "profile-work",
        },
      ],
    };
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
      { locale: "zh" },
    );

    await vi.waitFor(() => expect(state.configure).toHaveBeenCalled());
    using toastAdd = vi.spyOn(toastManager, "add");
    state.syncNow.mockResolvedValueOnce({
      imported: 2,
      totalSynced: 458,
      skipped: 0,
      syncedAt: "2026-12-14T10:00:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:00:00.000Z",
      lastImported: 2,
      totalSynced: 458,
      lastError: null,
    });

    await userEvent.click(page.getByRole("button", { name: "立即同步" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "success",
        title: "本次新增/更新 2 个 Cookie",
        description: "已同步总数：458 个 Cookie",
      }),
    );
    await expect.element(page.getByText(/已同步 458 个 Cookie/)).toBeVisible();

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 0,
      totalSynced: 458,
      skipped: 1,
      syncedAt: "2026-12-14T10:05:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: null,
    });

    await userEvent.click(page.getByRole("button", { name: "立即同步" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "warning",
        title: "本次无新增/更新 Cookie",
        description: "已同步总数：458 个 Cookie · 跳过 1 个",
      }),
    );

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 2,
      totalSynced: 458,
      skipped: 0,
      syncedAt: "2026-12-14T10:06:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: "Work profile unreadable.",
    });

    await userEvent.click(page.getByRole("button", { name: "立即同步" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "warning",
        title: "本次新增/更新 2 个 Cookie",
        description: "已同步总数：458 个 Cookie · Work profile unreadable.",
      }),
    );

    toastAdd.mockClear();
    state.syncNow.mockResolvedValueOnce({
      imported: 2,
      totalSynced: 458,
      skipped: 1,
      syncedAt: "2026-12-14T10:07:00.000Z",
    });
    state.status.mockResolvedValueOnce({
      enabled: true,
      syncing: false,
      lastSyncedAt: "2026-12-14T10:05:00.000Z",
      lastImported: 0,
      totalSynced: 458,
      lastError: "Work profile unreadable.",
    });

    await userEvent.click(page.getByRole("button", { name: "立即同步" }));

    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith({
        type: "warning",
        title: "本次新增/更新 2 个 Cookie",
        description: "已同步总数：458 个 Cookie · 跳过 1 个 · Work profile unreadable.",
      }),
    );
  });

  it("disables the switch and stops syncing when the policy forbids cookie import", async () => {
    reset();
    state.policy = { limits: { browserCookieImport: false } };
    state.zen = { enabled: true, mappings: [] };
    await using _screen = await render(
      <>
        <ZenCookieSyncSettings />
        <ZenCookieAutoSyncBridge />
      </>,
    );

    await expect.element(page.getByRole("switch")).toBeDisabled();
    await expect.element(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    await vi.waitFor(() =>
      expect(state.configure).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false, mappings: [] }),
      ),
    );
    expect(state.listSources).not.toHaveBeenCalled();
  });
});
