import { GTProvider } from "gt-react";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { RightPanelTabs } from "../components/RightPanelTabs";
import { SidebarThreadHeader } from "../components/sidebar/SidebarThreadHeader";
import { SidebarProvider } from "../components/ui/sidebar";
import {
  filterAvailableSettingsSearchItems,
  searchSettings,
} from "../components/settings/settingsSearch";
import { areIssuesShown } from "../issuesSetting/issuesShown";
import {
  isProductFeatureShown,
  isProductKeybindingShown,
  isProductSettingsSearchItemVisible,
  productSurface,
  resolveProductThreadReferenceCopyTarget,
  withoutHiddenProductKeybindings,
} from "./productFlags";

// Unit tests see core with upstream's flags and surfaces; this file switches
// to the Cue product's per test.
const product = vi.hoisted(() => ({ hidden: false }));
vi.mock("./productEntry", async () => {
  const { composeExperimentalWebFeatures } = await import("./WebProduct");
  const {
    CUE_PRODUCT_FLAGS,
    CUE_PRODUCT_SURFACES,
    UPSTREAM_PRODUCT_FLAGS,
    UPSTREAM_PRODUCT_SURFACES,
  } = await import("@t3tools/shared/productFlags");
  return {
    WEB_PRODUCT: {
      ...composeExperimentalWebFeatures([]),
      get flags() {
        return product.hidden ? CUE_PRODUCT_FLAGS : UPSTREAM_PRODUCT_FLAGS;
      },
      get surfaces() {
        return product.hidden ? CUE_PRODUCT_SURFACES : UPSTREAM_PRODUCT_SURFACES;
      },
    },
  };
});

afterEach(() => {
  product.hidden = false;
});

function renderLauncher() {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <RightPanelTabs
        mode="inline"
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        getShortcutContext={() => ({
          terminalFocus: false,
          terminalOpen: false,
          previewFocus: false,
          previewOpen: false,
          isWeb: true,
          isDesktop: false,
        })}
        surfaces={[]}
        environmentId={null}
        activeSurfaceId={null}
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        terminalLabelsById={new Map()}
        onActivate={() => undefined}
        onCloseSurface={() => undefined}
        onCloseSelectedSurfaces={() => undefined}
        onCloseOtherSurfaces={() => undefined}
        onCloseSurfacesToRight={() => undefined}
        onCloseAllSurfaces={() => undefined}
        onCopyFilePath={() => undefined}
        onAddBrowser={() => undefined}
        onAddBrowserInProfile={() => undefined}
        onAddTerminal={() => undefined}
        onAddPullRequest={() => undefined}
        onAddPullRequests={() => undefined}
        onAddDiff={() => undefined}
        onAddFiles={() => undefined}
        onAddDevice={() => undefined}
        browserAvailable
        terminalAvailable
        diffAvailable
        filesAvailable
        pullRequestAvailable
        pullRequestsAvailable
        deviceAvailable
      >
        <div>content</div>
      </RightPanelTabs>
    </GTProvider>,
  );
}

const HIDDEN_SURFACES = [">Pull request<", ">Linked items<"];
const KEPT_SURFACES = [">Browser<", ">Terminal<", ">Files<", ">Diff<", ">Device<"];

describe("hidden upstream features in the web app", () => {
  it("keeps every upstream entry point with upstream's flags", () => {
    expect(isProductFeatureShown("terminal")).toBe(true);
    const html = renderLauncher();
    for (const label of [...HIDDEN_SURFACES, ...KEPT_SURFACES]) expect(html).toContain(label);
    expect(withoutHiddenProductKeybindings(DEFAULT_RESOLVED_KEYBINDINGS)).toEqual(
      DEFAULT_RESOLVED_KEYBINDINGS,
    );
  });

  it("leaves the pull request surfaces out of the right-panel launcher", () => {
    product.hidden = true;
    const html = renderLauncher();
    for (const label of HIDDEN_SURFACES) expect(html).not.toContain(label);
    for (const label of KEPT_SURFACES) expect(html).toContain(label);
  });

  it("drops the hidden features' default shortcuts", () => {
    product.hidden = true;
    const commands = withoutHiddenProductKeybindings(mergeWithDefaultKeybindings([])).map(
      (binding) => binding.command,
    );
    for (const command of ["terminal.toggle", "pullRequest.copyNumber"]) {
      expect(commands).not.toContain(command);
    }
    expect(commands).not.toContain("thread.settle");
    expect(commands).toEqual(expect.arrayContaining(["rightPanel.toggle", "thread.copyReference"]));
    expect(isProductKeybindingShown("script.dev.run")).toBe(false);
  });

  it("drops the hidden features' settings from settings search", () => {
    const all = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
    });
    product.hidden = true;
    const hidden = all
      .filter((item) => !isProductSettingsSearchItemVisible(item))
      .map((item) => item.id);
    // Every id the flags name must still exist upstream, so a renamed row fails here.
    expect(hidden).toEqual(
      expect.arrayContaining([
        "pull-request-merge-method",
        "pull-request-routing",
        "auto-settle-inactive-threads",
        "auto-settle-merged-threads",
        "days-before-auto-settle",
        "keybinding-terminal.toggle",
        "keybinding-pullRequest.copyNumber",
        "keybinding-thread.settle",
        "remove-agent-credits-on-merge",
        "review-guides",
        "review-guide-model",
        "review-guide-instructions",
        "pull-request-links-open-in-app",
        "keep-threads-with-pull-requests",
        "mobile-app",
      ]),
    );
    expect(hidden.filter((id) => !id.startsWith("keybinding-"))).toHaveLength(12);
    expect(all.find((item) => item.id === "code-font")).toBeDefined();
    expect(isProductSettingsSearchItemVisible({ id: "code-font" })).toBe(true);
  });

  it("finds no pull request settings when searching for pull while pull requests are hidden", () => {
    const all = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
    });
    const search = (query: string) =>
      searchSettings(query, all.filter(isProductSettingsSearchItemVisible)).map((item) => ({
        id: item.id,
        title: item.title,
      }));
    const upstreamResults = search("pull").map((item) => item.id);
    expect(upstreamResults).toEqual(
      expect.arrayContaining([
        "default-diff-file-state",
        "thread-details-items",
        "boring-sidebar-multiline",
        "follow-change-request-templates",
        "keybinding-thread.copyReference",
      ]),
    );
    expect(
      search("pull").find((item) => item.id === "keybinding-thread.copyReference")?.title,
    ).toBe("Pull Request: Copy Link or Thread");

    expect(search("pr titles").map((item) => item.id)).toContain("source-control-writer-model");

    product.hidden = true;
    // Automatically pull is git pull; commit writing and PR templates are git text, not PR screens.
    expect(search("pull")).toEqual([
      { id: "automatic-pull", title: "Automatically pull" },
      { id: "source-control-writing-style", title: "Commit and pull request writing" },
      { id: "follow-change-request-templates", title: "Follow pull request templates" },
    ]);
    expect(search("copy thread link")).toEqual([
      { id: "keybinding-thread.copyReference", title: "Copy Thread Link" },
    ]);
    expect(search("pull request templates").map((item) => item.id)).toEqual([
      "follow-change-request-templates",
    ]);
    expect(search("pr titles").map((item) => item.id)).not.toContain("source-control-writer-model");
    expect(search("commit titles").map((item) => item.id)).toContain("source-control-writer-model");
  });

  it("copies the thread link, not an agent-linked PR, while pull requests are hidden", () => {
    const copyTarget = () =>
      resolveProductThreadReferenceCopyTarget({
        threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t-1") },
        title: "Fix the login flow",
        openPanelPullRequestUrl: undefined,
        pullRequests: [],
        linkedPullRequestUrl: "https://github.com/acme/app/pull/7",
      });
    expect(copyTarget()?.kind).toBe("pull-request");
    product.hidden = true;
    expect(copyTarget()).toMatchObject({ kind: "thread", successTitle: "Thread copied" });
  });

  it("finds Thread list in settings search only where the product offers it", () => {
    expect(isProductSettingsSearchItemVisible({ id: "thread-list" })).toBe(false);
    product.hidden = true;
    expect(isProductSettingsSearchItemVisible({ id: "thread-list" })).toBe(true);
  });

  it("shows Issues upstream, and in Cue only once the user turns them on", () => {
    expect(areIssuesShown(DEFAULT_CLIENT_SETTINGS)).toBe(true);
    expect(isProductSettingsSearchItemVisible({ id: "issues-page" })).toBe(false);
    product.hidden = true;
    expect(DEFAULT_CLIENT_SETTINGS.issuesEnabled).toBe(false);
    expect(areIssuesShown(DEFAULT_CLIENT_SETTINGS)).toBe(false);
    expect(areIssuesShown({ ...DEFAULT_CLIENT_SETTINGS, issuesEnabled: true })).toBe(true);
    expect(isProductSettingsSearchItemVisible({ id: "issues-page" })).toBe(true);
  });

  it("offers Compact composer only with the Cue composer", () => {
    expect(isProductSettingsSearchItemVisible({ id: "composer-compact" })).toBe(false);
    product.hidden = true;
    expect(isProductSettingsSearchItemVisible({ id: "composer-compact" })).toBe(true);
  });
});

function renderSidebarHeader() {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <SidebarProvider>
        <SidebarThreadHeader
          hasProjects
          projectScope={<span>project-scope-menu</span>}
          onNewProject={() => undefined}
          onNewThread={() => undefined}
          newThreadDisabled={false}
          newThreadShortcutLabel={null}
          newThreadInProjectShortcutLabel={null}
          showNewThreadInProjectHint={false}
          searchInputRef={{ current: null }}
          searchQuery=""
          onSearchQueryChange={() => undefined}
          onSearchKeyDown={() => undefined}
          onSearchFocus={() => undefined}
          isSearching={false}
          searchResultCount={0}
          activeSearchResultIndex={0}
          onClearSearch={() => undefined}
        />
      </SidebarProvider>
    </GTProvider>,
  );
}

describe("replaceable surfaces in the web app", () => {
  it("keeps upstream's search row buttons with upstream's surfaces", () => {
    expect(productSurface("sidebarProjects")).toBe("upstream");
    const html = renderSidebarHeader();
    expect(html).toContain("project-scope-menu");
    expect(html).toContain('aria-label="Add project"');
    expect(html).toContain('aria-label="New thread"');
  });

  it("leaves only search in the row for the Cue sidebar sections", () => {
    product.hidden = true;
    expect(productSurface("sidebarProjects")).toBe("cue");
    const html = renderSidebarHeader();
    expect(html).toContain('aria-label="Search threads"');
    expect(html).not.toContain("project-scope-menu");
    expect(html).not.toContain('aria-label="Add project"');
    expect(html).not.toContain('aria-label="New thread"');
  });
});
