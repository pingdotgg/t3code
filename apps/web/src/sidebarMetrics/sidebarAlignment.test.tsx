import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

// The width media queries see. With no width no query matches, which renders
// the desktop layout; a phone width renders the sidebar as a sheet.
const viewport = vi.hoisted(() => ({ width: null as number | null }));

// The jsdom test environment cannot load this repo's test setup (it imports
// `node:sea`), so the DOM is installed by hand before React and Base UI load.
await vi.hoisted(async () => {
  // @ts-expect-error jsdom ships no type declarations and this repo has no @types/jsdom.
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const source = window as unknown as Record<string, unknown>;
  // Node's own event classes cannot be dispatched on jsdom nodes.
  const replaced = new Set(["navigator", "Event", "CustomEvent", "EventTarget"]);
  for (const key of Object.getOwnPropertyNames(window)) {
    if (replaced.has(key) || !(key in globalThis)) {
      Object.defineProperty(globalThis, key, { configurable: true, value: source[key] });
    }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const matchesWidth = (query: string, width: number) =>
    query.split(" and ").every((part) => {
      const bound = /^\((min|max)-width: (\d+)px\)$/.exec(part);
      if (bound === null) return false;
      return bound[1] === "min" ? width >= Number(bound[2]) : width <= Number(bound[2]);
    });
  window.matchMedia = ((query: string) => ({
    matches: viewport.width !== null && matchesWidth(query, viewport.width),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  // Upstream's sidebar measures its brand; the markup is measured in Chromium instead.
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
  globalThis.ResizeObserver = window.ResizeObserver;
  // Base UI's scroll area asks for running animations, which jsdom does not track.
  window.Element.prototype.getAnimations = () => [];
});

// `product.upstreamSurfaces` switches to upstream's surfaces for one render.
const product = vi.hoisted(() => ({ upstreamSurfaces: false }));
vi.mock("../product/productEntry", async () => {
  const { composeExperimentalWebFeatures } = await import("../product/WebProduct");
  const { CUE_PRODUCT_FLAGS, CUE_PRODUCT_SURFACES, UPSTREAM_PRODUCT_SURFACES } =
    await import("@t3tools/shared/productFlags");
  const { TASKS_WEB_FEATURE } = await import("@t3tools/tasks-web/feature");
  // Run count badges require a live connection and sit outside the measured columns.
  const { threadRowAccessory: _row, chatHeaderAccessory: _header, ...tasks } = TASKS_WEB_FEATURE;
  const composed = composeExperimentalWebFeatures([tasks], {
    flags: CUE_PRODUCT_FLAGS,
    surfaces: CUE_PRODUCT_SURFACES,
  });
  return {
    WEB_PRODUCT: {
      ...composed,
      get surfaces() {
        return product.upstreamSurfaces ? UPSTREAM_PRODUCT_SURFACES : composed.surfaces;
      },
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  useMatches: (options: { select: (matches: ReadonlyArray<{ pathname: string }>) => string }) =>
    options.select([{ pathname: "/tasks" }]),
  useLocation: (options: { select: (location: { pathname: string }) => string }) =>
    options.select({ pathname: "/tasks" }),
  useNavigate: () => () => undefined,
  useParams: (options: { select: (params: object) => unknown }) => options.select({}),
  useRouter: () => ({
    navigate: () => undefined,
    subscribe: () => () => undefined,
    state: { matches: [{ pathname: "/tasks" }] },
  }),
  useRouterState: (options: {
    select: (state: { matches: ReadonlyArray<{ pathname: string }> }) => unknown;
  }) => options.select({ matches: [{ pathname: "/tasks" }] }),
  Link: (props: { className?: string; children?: ReactNode; "aria-label"?: string }) => (
    <a aria-label={props["aria-label"]} className={props.className}>
      {props.children}
    </a>
  ),
}));
// Upstream's layout renders the thread sidebar (`components/Sidebar.tsx`); it is
// replaced by the same composition with the data filled in (`ThreadSidebarUnderTest`).
const threadSidebar = vi.hoisted(() => ({ render: (): unknown => null }));
vi.mock("../components/Sidebar", () => ({ default: () => threadSidebar.render() }));
vi.mock("../components/LegacySidebar", () => ({ default: () => null }));
vi.mock("../components/settings/SettingsSidebarNav", () => ({ SettingsSidebarNav: () => null }));
// A box of the size the caller asks for, where the project's icon would load.
vi.mock("../components/ProjectFavicon", () => ({
  ProjectFavicon: (props: { className?: string }) => (
    <span data-project-icon className={`inline-block ${props.className ?? ""}`} />
  ),
}));
const environmentId = "env-local";
vi.mock("../state/entities", () => ({
  useServerConfigs: () => new Map([["env-local", { scratchWorkspaceRoot: "/home/scratch" }]]),
  useProjects: () => [],
  useQuietThreadShells: () => [],
  useDelegatedUnderParent: () => new Set(),
}));
vi.mock("../hooks/useThreadVisitedMigration", () => ({
  useThreadVisitedMigration: () => undefined,
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-local" }));
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => () => undefined }));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: (current: string | null) => current,
    startScratchThread: () => undefined,
  }),
}));

import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { GTProvider } from "gt-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer } from "vite-plus";

import type { ReactElement, ReactNode } from "react";

import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import type { SidebarCompactThreadRowProps } from "../sidebarThreadRow/SidebarCompactThreadRow";

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SidebarContent, SidebarGroup, SidebarProvider } = await import("../components/ui/sidebar");
const { AppSidebarLayout } = await import("../components/AppSidebarLayout");
const { SidebarChromeHeader } = await import("../components/sidebar/SidebarChrome");
const { createSearchHighlight } = await import("../components/sidebar/SidebarSearchResults");
const { SidebarThreadHeader } = await import("../components/sidebar/SidebarThreadHeader");
const { ProductSidebarNavigation } = await import("../product/ProductSlots");
const { SidebarProjectsSection } = await import("../sidebarProjects/SidebarProjectsSection");
const { SidebarThreadsSectionHeader } = await import("../sidebarProjects/SidebarThreadsSection");
const { SidebarDragBoundary, SidebarListSectionMarker } =
  await import("../components/sidebar/SidebarListMarkers");
const { DndContext } = await import("@dnd-kit/core");
const { SortableContext } = await import("@dnd-kit/sortable");
const { SidebarCompactThreadRow } = await import("../sidebarThreadRow/SidebarCompactThreadRow");
const { WorkspaceViewLayout } = await import("@t3tools/tasks-web");
const { getThemeColorsForMode, getThemeColorVariable, CUE_THEME } = await import("../themePalette");

const WEB_ROOT = NodeURL.fileURLToPath(new URL("../..", import.meta.url));

function project(id: string, title: string, workspaceRoot = `/work/${id}`) {
  const member = { environmentId, id, workspaceRoot, title };
  return {
    ...member,
    projectKey: `key-${id}`,
    displayName: title,
    memberProjects: [member],
    memberProjectRefs: [{ environmentId, projectId: id }],
  } as unknown as SidebarProjectSnapshot;
}

// All projects first (a fresh install), Cue, the scratch project as "No project", the rest under "More".
const PROJECTS = [
  project("cue", "Cue"),
  project("scratch", "scratch", "/home/scratch"),
  project("site", "Site"),
  project("docs", "Docs"),
  project("infra", "Infra"),
];

const THREAD_TITLES = ["Review the release", "Port the sidebar", "Plan the cutover"];

function threadRow(title: string, index: number): SidebarCompactThreadRowProps {
  const at = new Date(Date.UTC(2026, 0, 1, 12 - index)).toISOString();
  const noop = () => undefined;
  return {
    thread: {
      id: `thread-${index}`,
      environmentId,
      projectId: "cue",
      title,
      lastVisitedAt: at,
      latestRun: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      runtime: null,
      latestUserMessageAt: at,
      updatedAt: at,
      titleRegeneration: null,
    } as unknown as SidebarCompactThreadRowProps["thread"],
    variantAction: "settle",
    sweepAction: null,
    snoozeWakeLabelText: null,
    isActive: index === 0,
    jumpLabel: null,
    project: { id: "cue" } as unknown as SidebarCompactThreadRowProps["project"],
    projectDisplayName: "Cue",
    isRenaming: false,
    renamingTitle: "",
    onThreadClick: noop,
    onThreadActivate: noop,
    onStartRename: noop,
    onRenameTitleChange: noop,
    onCommitRename: noop,
    onCancelRename: noop,
    onContextMenu: noop,
  };
}

/**
 * The thread sidebar's composition (`components/Sidebar.tsx`): the chrome header,
 * then one scroll with the Search row and our sections, and the thread list
 * opening with the Threads header. Upstream's layout adds the sidebar toggle.
 */
function ThreadSidebarUnderTest() {
  const noop = () => undefined;
  return (
    <>
      <SidebarChromeHeader isElectron={false} />
      <SidebarContent className="min-h-full">
        <SidebarGroup className="z-[1] -mb-(--sidebar-content-inset)">
          <SidebarThreadHeader
            hasProjects
            projectScope={null}
            onNewProject={noop}
            onNewThread={noop}
            newThreadDisabled={false}
            newThreadShortcutLabel={null}
            newThreadInProjectShortcutLabel={null}
            showNewThreadInProjectHint={false}
            searchInputRef={{ current: null }}
            searchQuery=""
            onSearchQueryChange={noop}
            onSearchKeyDown={noop}
            onSearchFocus={noop}
            isSearching={false}
            searchResultKeys={[]}
            searchHighlight={createSearchHighlight()}
            onClearSearch={noop}
          />
        </SidebarGroup>
        <SidebarGroup className="z-[1] -mb-(--sidebar-content-inset)">
          <ProductSidebarNavigation />
          <SidebarProjectsSection projectGroups={PROJECTS} onAddProject={noop} loaded />
        </SidebarGroup>
        <SidebarGroup className="flex-1" role="presentation" data-sidebar-thread-list="">
          <DndContext>
            <SortableContext items={[]}>
              <ul role="presentation" className="relative flex flex-1 flex-col gap-px">
                <SidebarDragBoundary
                  marker="pinned-header"
                  label="Pinned"
                  visible={false}
                  isDropTarget={false}
                />
                <SidebarListSectionMarker marker="pinned-divider">
                  <SidebarThreadsSectionHeader
                    onNewThread={noop}
                    currentEnvironmentId={null}
                    newThreadDisabled={false}
                    newThreadShortcutLabel={null}
                    placement="list"
                  />
                </SidebarListSectionMarker>
                {THREAD_TITLES.map((title, index) => (
                  <SidebarCompactThreadRow key={title} {...threadRow(title, index)} />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
        </SidebarGroup>
      </SidebarContent>
    </>
  );
}

threadSidebar.render = () => <ThreadSidebarUnderTest />;

function SearchRowUnderTest() {
  const noop = () => undefined;
  return (
    <SidebarProvider>
      <SidebarThreadHeader
        hasProjects
        projectScope={null}
        onNewProject={noop}
        onNewThread={noop}
        newThreadDisabled={false}
        newThreadShortcutLabel={null}
        newThreadInProjectShortcutLabel={null}
        showNewThreadInProjectHint={false}
        searchInputRef={{ current: null }}
        searchQuery=""
        onSearchQueryChange={noop}
        onSearchKeyDown={noop}
        onSearchFocus={noop}
        isSearching={false}
        searchResultKeys={[]}
        searchHighlight={createSearchHighlight()}
        onClearSearch={noop}
      />
    </SidebarProvider>
  );
}

function SidebarUnderTest() {
  return (
    <AppSidebarLayout>
      <main />
    </AppSidebarLayout>
  );
}

async function renderMarkup(element: ReactElement): Promise<string> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <GTProvider locale="en" translations={{}}>
        {element}
      </GTProvider>,
    );
  });
  const html = container.innerHTML;
  await act(async () => root.unmount());
  container.remove();
  return html;
}

/** The app stylesheet, compiled by the app's Tailwind plugin over the app's sources. */
async function compileAppCss(): Promise<string> {
  const server = await createServer({
    configFile: false,
    root: WEB_ROOT,
    logLevel: "silent",
    appType: "custom",
    // Off the app's own cache, which the dev server uses.
    cacheDir: `${NodeOS.tmpdir()}/cue-sidebar-alignment-vite`,
    plugins: [tailwindcss()],
    // No HMR socket: it would take Vite's fixed port, which parallel tests share.
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  try {
    const module = await server.ssrLoadModule("/src/index.css?inline");
    return module.default as string;
  } finally {
    await server.close();
  }
}

let appCss: Promise<string> | undefined;
const compiledAppCss = () => (appCss ??= compileAppCss());

/** Prefers the installed Chrome, then Playwright's Chromium. */
async function launchBrowser(): Promise<Browser | null> {
  for (const channel of ["chrome", undefined]) {
    try {
      return await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
    } catch {
      // Try the next browser.
    }
  }
  return null;
}

interface Box {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}
interface MeasuredRow {
  readonly name: string;
  readonly row: Box;
  readonly icon: Box | null;
  readonly label: Box;
}

/** Runs in the page: the row, icon and label boxes of each named row, relative to the sidebar. */
function measureRows(names: ReadonlyArray<string>): MeasuredRow[] {
  const sidebar = document.querySelector('[data-slot="sidebar-inner"]')!.getBoundingClientRect();
  const box = (element: Element): Box => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left - sidebar.left,
      top: rect.top - sidebar.top,
      bottom: rect.bottom - sidebar.top,
    };
  };
  const leaves = [...document.querySelectorAll('[data-slot="sidebar-inner"] span')].filter(
    (element) => element.childElementCount === 0,
  );
  return names.map((name) => {
    if (name === "Search") {
      const input = document.querySelector('input[aria-label="Search threads"]')!;
      let row = input.parentElement!;
      while (row.querySelector("svg") === null) row = row.parentElement!;
      return { name, row: box(row), icon: box(row.querySelector("svg")!), label: box(input) };
    }
    const label = leaves.find((element) => element.textContent === name);
    if (label === undefined) throw new Error(`No row labelled "${name}"`);
    const row = label.closest('[data-sidebar="menu-button"], [data-testid="sidebar-row-compact"]');
    if (row === null) {
      // A section header has no icon: its title starts where icons do. Its row
      // is the header, the toggle's parent.
      const header = label.closest("button[aria-expanded]")!.parentElement!;
      return { name, row: box(header), icon: null, label: box(label) };
    }
    const icon = row.querySelector("svg, [data-project-icon]")!;
    return { name, row: box(row), icon: box(icon), label: box(label) };
  });
}

interface MeasuredHeader {
  /** Whether upstream's sidebar toggle shows; the sidebar's width decides its mode instead. */
  readonly toggleShown: boolean;
  readonly headerHeight: number;
  readonly topbarHeight: number;
  readonly hasBrand: boolean;
}

/** Runs in the page: upstream's sidebar toggle and the chrome header above the Search row. */
function measureHeader(): MeasuredHeader {
  const sidebar = document.querySelector('[data-slot="sidebar-inner"]')!;
  const toggleIcon = document.querySelector('[data-sidebar-control] [data-sidebar="trigger"] svg')!;
  const header = sidebar.firstElementChild!;
  const probe = document.createElement("div");
  probe.style.height = "var(--workspace-topbar-height)";
  sidebar.append(probe);
  const topbarHeight = probe.getBoundingClientRect().height;
  probe.remove();
  return {
    toggleShown: toggleIcon.checkVisibility(),
    headerHeight: header.getBoundingClientRect().height,
    topbarHeight,
    hasBrand:
      header.querySelector('a[aria-label="Go to threads"]') !== null ||
      header.textContent!.includes("Cue") ||
      header.querySelector("[data-environment-identification]") !== null,
  };
}

const PROJECT_ROWS = ["All projects", "Cue", "No project", "More"];
const ROWS = ["Search", "Projects", ...PROJECT_ROWS, "Threads", ...THREAD_TITLES];

/** The space between each row and the next, rounded to 0.1px. */
const gapsBetween = (rows: ReadonlyArray<MeasuredRow>) =>
  rows.slice(1).map((row, index) => Math.round((row.row.top - rows[index]!.row.bottom) * 10) / 10);

const expectWithinPixel = (what: string, actual: number, expected: number) =>
  expect(
    Math.abs(actual - expected),
    `${what} at ${actual}px, expected ${expected}px`,
  ).toBeLessThanOrEqual(1);

const browser = await launchBrowser();

afterAll(async () => {
  await browser?.close();
});

describe.skipIf(browser === null)("sidebar alignment (real layout in Chromium)", () => {
  let page: Page;
  let rows: Map<string, MeasuredRow>;
  let header: MeasuredHeader;

  beforeAll(async () => {
    const [markup, css] = await Promise.all([renderMarkup(<SidebarUnderTest />), compiledAppCss()]);
    page = await browser!.newPage({ viewport: { width: 1200, height: 900 } });
    await page.setContent(
      `<!doctype html><html><head><style>${css}</style></head><body>${markup}</body></html>`,
    );
    rows = new Map((await page.evaluate(measureRows, ROWS)).map((row) => [row.name, row]));
    header = await page.evaluate(measureHeader);
  });

  afterAll(async () => {
    await page?.close();
  });

  const row = (name: string) => rows.get(name)!;

  it("starts every row's icon and label where the Search row's do", () => {
    const search = row("Search");
    for (const name of ROWS) {
      const measured = row(name);
      if (measured.icon === null) {
        // Section headers: the title starts at the icon edge.
        expectWithinPixel(`${name} title`, measured.label.left, search.icon!.left);
      } else {
        expectWithinPixel(`${name} icon`, measured.icon.left, search.icon!.left);
        expectWithinPixel(`${name} label`, measured.label.left, search.label.left);
      }
    }
  });

  it("spaces the rows of every section alike, the thread rows included", () => {
    const rowGaps = [PROJECT_ROWS, THREAD_TITLES].flatMap((names) => gapsBetween(names.map(row)));
    expect(new Set(rowGaps)).toEqual(new Set([rowGaps[0]]));
    expect(rowGaps[0]).toBeGreaterThan(0);
    // A section header sits the same row gap above its first row.
    expect(gapsBetween([row("Projects"), row("All projects")])).toEqual([rowGaps[0]]);
    expect(gapsBetween([row("Threads"), row(THREAD_TITLES[0]!)])).toEqual([rowGaps[0]]);
  });

  it("separates Search from Projects by one sidebar inset", async () => {
    const inset = await page
      .locator('[data-slot="sidebar-inner"] [data-sidebar="group"]')
      .first()
      .evaluate((group) => Number.parseFloat(getComputedStyle(group).paddingTop));
    expect(gapsBetween([row("Search"), row("Projects")])).toEqual([inset]);
  });

  it("uses the same section gap before Projects and Threads", () => {
    const projectGap = gapsBetween([row("Search"), row("Projects")]);
    expect(projectGap).toEqual(gapsBetween([row("More"), row("Threads")]));
    expect(projectGap[0]).toBeGreaterThan(gapsBetween(PROJECT_ROWS.map(row))[0]!);
  });

  it("shows no sidebar toggle on desktop, where the sidebar's width decides its mode", () => {
    expect(header.toggleShown).toBe(false);
  });

  it("shows no brand or stage badge above Search, in a titlebar-high header", () => {
    expect(header.hasBrand).toBe(false);
    expect(header.topbarHeight).toBeGreaterThan(0);
    expectWithinPixel("header height", header.headerHeight, header.topbarHeight);
  });

  /** The computed colour of an element in the sidebar. */
  const colorOf = (selector: string) =>
    page.$eval(selector, (element) => getComputedStyle(element).color);
  const opacityOf = (selector: string) =>
    page.$eval(selector, (element) => getComputedStyle(element).opacity);
  /** The colour `text-foreground` gives, read off a probe in the sidebar. */
  const brightColor = () =>
    page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "text-foreground";
      document.querySelector('[data-slot="sidebar-inner"]')!.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
  const pointAt = async (selector: string) => {
    const box = (await page.locator(selector).first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };

  it("keeps every icon button dim until the pointer is on that button", async () => {
    // The section titles' dim tone, read while nothing is hovered.
    await page.mouse.move(1100, 800);
    const dim = await colorOf('[data-testid="sidebar-threads-toggle"]');
    const bright = await brightColor();
    expect(dim).not.toBe(bright);
    const buttons = [
      {
        reveal: '[data-testid="sidebar-threads-toggle"]',
        button: 'button[aria-label="New thread"]',
      },
      {
        reveal: '[data-testid="sidebar-projects-toggle"]',
        button: 'button[aria-label="Add project"]',
      },
      {
        reveal: '[data-sidebar="menu-button"]:has-text("Cue")',
        button:
          '[data-sidebar="menu-button"]:has-text("Cue") [data-testid="sidebar-project-row-actions"] button >> nth=0',
      },
      {
        reveal: '[data-sidebar="menu-button"]:has-text("Cue")',
        button:
          '[data-sidebar="menu-button"]:has-text("Cue") [data-testid="sidebar-project-row-actions"] button >> nth=1',
      },
      {
        reveal: '[data-testid="sidebar-row-compact"]:has-text("Port the sidebar")',
        button: 'button[aria-label="Thread actions for Port the sidebar"]',
      },
    ];
    for (const { reveal, button } of buttons) {
      await pointAt(reveal);
      expect(await opacityOf(button), `${button} revealed`).toBe("1");
      expect(await colorOf(button), `${button} with its row hovered`).toBe(dim);
      await pointAt(button);
      expect(await colorOf(button), `${button} hovered`).toBe(bright);
    }
  });
});

/**
 * The layout's markup at a phone width before and after its toggle opens the
 * sidebar sheet. The sheet is portaled into the body, so the body is read.
 */
async function renderPhoneSidebarMarkup(width: number) {
  viewport.width = width;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <GTProvider locale="en" translations={{}}>
          <SidebarUnderTest />
        </GTProvider>,
      );
    });
    const closed = document.body.innerHTML;
    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-sidebar-control] [data-sidebar="trigger"]')!
        .click();
    });
    // Base UI clears the sheet's starting style a frame after it mounts.
    await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
    const open = document.body.innerHTML;
    if (!open.includes('data-mobile="true"')) throw new Error("The sidebar sheet did not open");
    return { closed, open };
  } finally {
    await act(async () => root.unmount());
    container.remove();
    viewport.width = null;
  }
}

interface MeasuredPhoneToggles {
  /** The left edge of each sidebar toggle icon a person can see. */
  readonly iconLefts: ReadonlyArray<number>;
  /** The Search row's icon in the sheet, when the sheet is open. */
  readonly searchIconLeft: number | null;
}

/** Runs in the page: the visible sidebar toggles and the sheet's Search row icon. */
function measurePhoneToggles(): MeasuredPhoneToggles {
  const iconLefts = [...document.querySelectorAll('[data-sidebar="trigger"]')]
    .filter((trigger) =>
      trigger.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    )
    .map((trigger) => trigger.querySelector("svg")!.getBoundingClientRect().left);
  const search = document.querySelector('[data-mobile="true"] input[aria-label="Search threads"]');
  let row = search?.parentElement ?? null;
  while (row !== null && row.querySelector("svg") === null) row = row.parentElement;
  return {
    iconLefts,
    searchIconLeft: row?.querySelector("svg")!.getBoundingClientRect().left ?? null,
  };
}

describe.skipIf(browser === null)("sidebar toggle on phones (real layout in Chromium)", () => {
  // The fixed toggle floats above the sheet's layer, so a second visible toggle
  // overlaps the sheet's own one; a toggle that moves on opening reads as two.
  it.each([
    [390, 844],
    [412, 915],
  ])(
    "shows one sidebar toggle, open or closed, on the row icon edge at %ix%i",
    async (width, height) => {
      const [markup, css] = await Promise.all([renderPhoneSidebarMarkup(width), compiledAppCss()]);
      const page = await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: 3 });
      const screenshotDir = process.env.SIDEBAR_TOGGLE_SCREENSHOT_DIR;
      try {
        const measure = async (state: "closed" | "open") => {
          await page.setContent(
            `<!doctype html><html ${cueThemeRoot("dark")}><head><style>${css}</style></head><body>${markup[state]}</body></html>`,
          );
          if (screenshotDir) {
            const name = `${screenshotDir}/${width}x${height}-${state}`;
            await page.screenshot({ path: `${name}.png` });
            await page.screenshot({
              path: `${name}-toggle.png`,
              clip: { x: 0, y: 0, width: 64, height: 64 },
              scale: "device",
            });
          }
          return page.evaluate(measurePhoneToggles);
        };
        const closed = await measure("closed");
        const open = await measure("open");
        expect(closed.iconLefts, "toggles with the sidebar closed").toHaveLength(1);
        expect(open.iconLefts, "toggles with the sidebar open").toHaveLength(1);
        expectWithinPixel("open toggle icon", open.iconLefts[0]!, closed.iconLefts[0]!);
        expectWithinPixel("open toggle icon", open.iconLefts[0]!, open.searchIconLeft!);
      } finally {
        await page.close();
      }
    },
  );
});

/** The `<html>` attributes `applyThemePalette` sets for the Cue theme in `mode`. */
function cueThemeRoot(mode: "light" | "dark"): string {
  const colors = getThemeColorsForMode(CUE_THEME, mode)!;
  const variables = Object.entries(colors)
    .map(([role, value]) => `${getThemeColorVariable(role as keyof typeof colors)}:${value}`)
    .join(";");
  return `data-theme-id="${CUE_THEME.id}" class="${mode}" style="${variables}"`;
}

interface MeasuredText {
  readonly color: string;
  readonly weight: string;
  /** The colour as painted on the sidebar background, in sRGB channels. */
  readonly painted: ReadonlyArray<number>;
  /** WCAG contrast of `painted` against the sidebar background. */
  readonly contrast: number;
}

/**
 * Runs in the page: the text colour and weight of each named row label, the
 * Search placeholder and the theme’s resting colour on the sidebar background.
 */
function measureText(input: { readonly names: ReadonlyArray<string>; readonly ink: string }) {
  const sidebar = document.querySelector('[data-slot="sidebar-inner"]')!;
  const background = getComputedStyle(sidebar).backgroundColor;
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const paint = (color: string, alpha = 1) => {
    context.globalAlpha = 1;
    context.fillStyle = background;
    context.fillRect(0, 0, 1, 1);
    context.globalAlpha = alpha;
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data.subarray(0, 3));
  };
  const luminance = (channels: ReadonlyArray<number>) =>
    channels
      .map((channel) => channel / 255)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const backgroundLuminance = luminance(paint(background));
  const measure = (style: CSSStyleDeclaration): MeasuredText => {
    const painted = paint(style.color);
    const [lighter, darker] = [luminance(painted), backgroundLuminance].toSorted((a, b) => b - a);
    return {
      color: style.color,
      weight: style.fontWeight,
      painted,
      contrast: (lighter! + 0.05) / (darker! + 0.05),
    };
  };
  const leaves = [...sidebar.querySelectorAll("span")].filter(
    (element) => element.childElementCount === 0,
  );
  const inkRow = paint(input.ink);
  const text = Object.fromEntries(
    input.names.map((name) => {
      if (name === "Search") {
        const search = document.querySelector('input[aria-label="Search threads"]')!;
        return [name, measure(getComputedStyle(search, "::placeholder"))];
      }
      const label = leaves.find((element) => element.textContent === name);
      if (label === undefined) throw new Error(`No row labelled "${name}"`);
      return [name, measure(getComputedStyle(label))];
    }),
  );
  return { text, inkRow };
}

// Inactive rows of each kind; "All projects" and the first thread are active.
const RESTING_ROWS = ["Cue", "No project", "More"];
const RESTING_THREADS = THREAD_TITLES.slice(1);

describe.skipIf(browser === null)("sidebar text under the Cue theme (Chromium)", () => {
  // Cue uses the palette in light mode and translucent off-white over dark glass.
  it.each([
    ["light", getThemeColorsForMode(CUE_THEME, "light")!.sidebarMutedForeground],
    ["dark", "rgb(235 238 244 / 78%)"],
  ] as const)(
    "gives Search and every resting row one tone and weight, in %s",
    async (mode, ink) => {
      const [markup, css] = await Promise.all([
        renderMarkup(<SidebarUnderTest />),
        compiledAppCss(),
      ]);
      const page = await browser!.newPage({ viewport: { width: 1200, height: 900 } });
      try {
        await page.setContent(
          `<!doctype html><html ${cueThemeRoot(mode)}><head><style>${css}</style></head><body>${markup}</body></html>`,
        );
        await page.mouse.move(1100, 800);
        const { text, inkRow } = await page.evaluate(measureText, {
          names: ["Search", ...RESTING_ROWS, ...RESTING_THREADS, "Projects", "Threads"],
          ink,
        });
        const search = text.Search!;
        for (const name of [...RESTING_ROWS, ...RESTING_THREADS]) {
          expect(text[name]!.color, `${name} colour`).toBe(search.color);
          expect(text[name]!.weight, `${name} weight`).toBe(search.weight);
        }
        expect(search.weight).toBe("400");
        // The sidebar's muted foreground is the row ink.
        search.painted.forEach((channel, index) =>
          expect(Math.abs(channel - inkRow[index]!), `channel ${index}`).toBeLessThanOrEqual(2),
        );
        // Section titles stay a step dimmer than the rows, at their weight.
        for (const title of ["Projects", "Threads"]) {
          expect(text[title]!.contrast, `${title} title`).toBeLessThan(search.contrast);
          expect(text[title]!.weight, `${title} weight`).toBe(search.weight);
        }
        // Hover and active keep the menu buttons' own colours; active is no bolder.
        const project = '[data-sidebar="menu-button"]:has-text("Cue")';
        await page.hover(project);
        expect(await page.$eval(project, (row) => getComputedStyle(row).color)).not.toBe(
          search.color,
        );
        const active = await page.$eval(
          '[data-sidebar="menu-button"][data-active="true"]',
          (row) => {
            const style = getComputedStyle(row);
            return { color: style.color, weight: style.fontWeight };
          },
        );
        expect(active.color).not.toBe(search.color);
        expect(active.weight).toBe(search.weight);
      } finally {
        await page.close();
      }
    },
  );

  it("keeps upstream's medium Search row with upstream's surfaces", async () => {
    const css = await compiledAppCss();
    const weight = async () => {
      const markup = await renderMarkup(<SearchRowUnderTest />);
      const page = await browser!.newPage();
      try {
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body>${markup}</body></html>`,
        );
        return await page.$eval(
          'input[aria-label="Search threads"]',
          (input) => getComputedStyle(input, "::placeholder").fontWeight,
        );
      } finally {
        await page.close();
      }
    };
    expect(await weight()).toBe("400");
    product.upstreamSurfaces = true;
    try {
      expect(await weight()).toBe("500");
    } finally {
      product.upstreamSurfaces = false;
    }
  });
});

/**
 * The Tasks feature's page shell (`WorkspaceViewLayout`) with a title, a
 * control on the right like the Tasks filters, and a table as its content.
 */
function TasksPageUnderTest({ sidebarOpen }: { readonly sidebarOpen: boolean }) {
  return (
    <SidebarProvider defaultOpen={sidebarOpen}>
      <WorkspaceViewLayout
        title="Tasks"
        toolbar={
          <>
            <span className="min-w-0 flex-1" />
            <button type="button">All statuses</button>
          </>
        }
        onNavigateBack={() => undefined}
      >
        <table data-page-content className="w-full">
          <tbody>
            <tr>
              <td>Row</td>
            </tr>
          </tbody>
        </table>
      </WorkspaceViewLayout>
    </SidebarProvider>
  );
}

interface MeasuredPage {
  readonly headerHeight: number;
  readonly topbarHeight: number;
  readonly titleLeft: number;
  readonly titlebarContentLeft: number;
  readonly controlRight: number;
  readonly contentLeft: number;
  readonly contentRight: number;
}

/** Runs in the page: the page header, its title and control, and the content's edges. */
function measurePage(): MeasuredPage {
  const header = document.querySelector("header")!;
  const content = document.querySelector("[data-page-content]")!.getBoundingClientRect();
  const probe = document.createElement("div");
  probe.style.width = "var(--workspace-titlebar-content-left)";
  header.append(probe);
  const titlebarContentLeft = probe.getBoundingClientRect().width;
  probe.style.width = "var(--workspace-topbar-height)";
  const topbarHeight = probe.getBoundingClientRect().width;
  probe.remove();
  return {
    headerHeight: header.getBoundingClientRect().height,
    topbarHeight,
    titleLeft: header.querySelector("h1")!.getBoundingClientRect().left,
    titlebarContentLeft,
    controlRight: header.querySelector("button")!.getBoundingClientRect().right,
    contentLeft: content.left,
    contentRight: content.right,
  };
}

describe.skipIf(browser === null)("Tasks page header alignment (real layout in Chromium)", () => {
  const pages = new Map<"open" | "collapsed", MeasuredPage>();

  beforeAll(async () => {
    const css = await compiledAppCss();
    for (const state of ["open", "collapsed"] as const) {
      const markup = await renderMarkup(<TasksPageUnderTest sidebarOpen={state === "open"} />);
      const page = await browser!.newPage({ viewport: { width: 1200, height: 800 } });
      await page.setContent(
        `<!doctype html><html><head><style>${css}</style></head><body>${markup}</body></html>`,
      );
      pages.set(state, await page.evaluate(measurePage));
      await page.close();
    }
  });

  it("uses the shared top bar height", () => {
    const open = pages.get("open")!;
    expect(open.topbarHeight).toBeGreaterThan(0);
    expectWithinPixel("header height", open.headerHeight, open.topbarHeight);
  });

  it("starts the content under the page title and ends it under the last control", () => {
    const open = pages.get("open")!;
    expect(open.contentLeft).toBeGreaterThan(0);
    expectWithinPixel("content left edge", open.contentLeft, open.titleLeft);
    expectWithinPixel("content right edge", open.contentRight, open.controlRight);
  });

  it("moves the title clear of the shared sidebar toggle when the sidebar is collapsed", () => {
    const collapsed = pages.get("collapsed")!;
    expect(collapsed.titlebarContentLeft).toBeGreaterThan(collapsed.contentLeft);
    expectWithinPixel("collapsed title", collapsed.titleLeft, collapsed.titlebarContentLeft);
    expectWithinPixel(
      "collapsed content left edge",
      collapsed.contentLeft,
      pages.get("open")!.contentLeft,
    );
  });
});
