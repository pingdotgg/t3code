import { GTProvider } from "gt-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  // Base UI's combobox waits for its popup's animations.
  window.Element.prototype.getAnimations = () => [];
  // Upstream's context strip measures its labels.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(window.document, "fonts", {
    configurable: true,
    value: { addEventListener: () => undefined, removeEventListener: () => undefined },
  });
});

const { act, cloneElement, createRef, useImperativeHandle } = await import("react");
const { createRoot } = await import("react-dom/client");
type Root = import("react-dom/client").Root;
type ReactNode = import("react").ReactNode;
type ReactElement = import("react").ReactElement;

const state = vi.hoisted(() => ({
  surface: "cue" as "upstream" | "cue",
  serverThread: null as Record<string, unknown> | null,
  draftThread: null as Record<string, unknown> | null,
  projects: [] as Array<Record<string, unknown>>,
  environments: [] as Array<{ environmentId: string }>,
  addTargets: [] as Array<{ environmentId: string; label: string; machine: string }>,
  scratchRoot: "/scratch",
  updateMetadata: vi.fn(async (_input: unknown) => ({ _tag: "Success" })),
  retargetDraft: vi.fn(),
  setDraftThreadContext: vi.fn(),
  openAddProjectToMachine: vi.fn(),
  branchSelector: vi.fn(),
  openBranchPicker: vi.fn(),
}));

vi.mock("../product/productFlags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../product/productFlags")>()),
  productSurface: () => state.surface,
}));
// Tooltips render their text next to the trigger, so a test can read it.
vi.mock("../components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) =>
    children === undefined ? render : cloneElement(render, undefined, children),
  TooltipPopup: ({ children }: { children: ReactNode }) => (
    <span data-testid="tooltip">{children}</span>
  ),
  useTooltipScrollTracker: () => null,
  useTooltipHoldPositionOnExit: () => false,
}));
vi.mock("../components/ProjectFavicon", () => ({
  ProjectFavicon: ({ project }: { project: { title: string } }) => (
    <span data-testid="favicon">{project.title.slice(0, 2).toUpperCase()}</span>
  ),
}));
vi.mock("../state/entities", () => {
  const byRef = (ref: { projectId: string } | null) =>
    ref === null ? null : (state.projects.find((project) => project.id === ref.projectId) ?? null);
  return {
    useThreadShell: () => state.serverThread,
    useProject: byRef,
    useProjects: () => state.projects,
    useThreadShells: () => [],
  };
});
vi.mock("../composerDraftStore", () => {
  const store = {
    getDraftSession: () => state.draftThread,
    getDraftThreadByRef: () => state.draftThread,
    setDraftThreadContext: state.setDraftThreadContext,
  };
  return { useComposerDraftStore: (select: (value: typeof store) => unknown) => select(store) };
});
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchWorkspaceRootFor: () => state.scratchRoot }),
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments }),
}));
vi.mock("../hooks/useAddProjectTargets", () => ({
  useAddProjectTargets: () => state.addTargets,
}));
vi.mock("../components/AddProjectToMachineDialog", () => ({
  openAddProjectToMachine: state.openAddProjectToMachine,
}));
vi.mock("../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const emptyShellsAtom = Atom.make([]);
  return {
    threadEnvironment: { updateMetadata: "updateMetadata" },
    environmentThreadShells: { threadShellsForProjectRefsAtom: () => emptyShellsAtom },
  };
});
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => state.updateMetadata }));
vi.mock("./useRetargetDraftToProject", () => ({
  useRetargetDraftToProject: () => state.retargetDraft,
}));
// Upstream's branch selector loads refs from the server; the stub records what
// the row hands it and exposes the same `open` handle.
vi.mock("../components/BranchToolbarBranchSelector", () => ({
  BranchToolbarBranchSelector: (props: {
    ref?: import("react").Ref<{ open: () => void }>;
    showPullRequestBadge?: boolean;
  }) => {
    state.branchSelector(props);
    useImperativeHandle(props.ref, () => ({ open: state.openBranchPicker }));
    return (
      <span
        data-testid="branch-selector"
        data-pr-badge={String(props.showPullRequestBadge ?? true)}
      >
        <button type="button">main</button>
      </span>
    );
  },
}));

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { BranchToolbarHandle } from "../components/BranchToolbar";
import { claimSidebarThreads } from "../product/sidebarThreadClaims";
import type { CueComposerContextRowProps } from "./CueComposerContextRow";

const { CueComposerContextRow } = await import("./CueComposerContextRow");
const { BranchToolbar } = await import("../components/BranchToolbar");
const { composerShortcutScope, showsCueComposerContextRow } =
  await import("./composerContextRowSurface");

const ENV = EnvironmentId.make("env-1");
const THREAD = ThreadId.make("thread-1");

const project = (id: string, title: string, workspaceRoot = `/work/${id}`) => ({
  id,
  environmentId: ENV,
  title,
  workspaceRoot,
});
const CUE = project("p-up", "Cue");
const KV = project("p-kv", "Kv store");
const RELAY = project("p-relay", "Relay");
const SCRATCH = project("p-scratch", "No project", "/scratch");

function rowProps(overrides: Partial<CueComposerContextRowProps> = {}): CueComposerContextRowProps {
  return {
    environmentId: ENV,
    threadId: THREAD,
    isGitRepo: true,
    forceNewWorktree: false,
    envMode: "local",
    onEnvModeChange: vi.fn(),
    envLocked: false,
    startFromOrigin: false,
    onStartFromOriginChange: vi.fn(),
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function render(element: ReactElement) {
  return act(async () =>
    root.render(
      <GTProvider locale="en" translations={{}}>
        {element}
      </GTProvider>,
    ),
  );
}

function click(element: Element) {
  return act(async () => {
    element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function byLabel(label: string) {
  return container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
}

/** The text a user sees in an element, without the tooltips this file renders inline. */
function visibleText(element: Element | null) {
  const copy = element?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll("[data-testid=tooltip]").forEach((tooltip) => tooltip.remove());
  return copy?.textContent;
}

function optionByText(text: string) {
  return Array.from(document.querySelectorAll<HTMLElement>("[role=option]")).find((option) =>
    option.textContent?.includes(text),
  );
}

beforeEach(() => {
  state.surface = "cue";
  state.serverThread = null;
  state.draftThread = null;
  state.projects = [CUE, KV, RELAY, SCRATCH];
  state.environments = [{ environmentId: ENV }];
  state.addTargets = [];
  state.updateMetadata.mockClear();
  state.retargetDraft.mockClear();
  state.setDraftThreadContext.mockClear();
  state.openAddProjectToMachine.mockClear();
  state.branchSelector.mockClear();
  state.openBranchPicker.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("the row under the composer", () => {
  it("puts upstream's checkout mode and branch after the project, with upstream's actions", async () => {
    state.draftThread = { environmentId: ENV, projectId: CUE.id, worktreePath: null };
    const onEnvModeChange = vi.fn();
    const onStartFromOriginChange = vi.fn();
    const ref = createRef<BranchToolbarHandle>();
    await render(
      <CueComposerContextRow
        {...rowProps({
          ref,
          onEnvModeChange,
          onStartFromOriginChange,
          draftId: "draft-3" as never,
        })}
      />,
    );

    const workspace = container.querySelector("[data-context-row-workspace]")!;
    expect(visibleText(workspace)).toBe("Current checkoutmain");
    await click(workspace.querySelector('[aria-label="Workspace"]')!);
    await click(optionByText("New worktree")!);
    expect(onEnvModeChange).toHaveBeenCalledWith("worktree");

    const branchProps = state.branchSelector.mock.calls.at(-1)?.[0];
    expect(branchProps).toMatchObject({
      environmentId: ENV,
      threadId: THREAD,
      effectiveEnvModeOverride: "local",
      onStartFromOriginChange,
      showPullRequestBadge: false,
    });
    // The composer.branch shortcut reaches the branch picker through the row.
    ref.current?.openBranchPicker();
    expect(state.openBranchPicker).toHaveBeenCalledOnce();
  });

  it("shows a started thread's locked checkout as V1's label", async () => {
    state.serverThread = {
      environmentId: ENV,
      id: THREAD,
      projectId: CUE.id,
      worktreePath: null,
    };
    await render(<CueComposerContextRow {...rowProps({ envLocked: true })} />);
    expect(visibleText(container.querySelector("[data-context-row-workspace]"))).toBe(
      "Local checkoutmain",
    );
  });

  it("is not shown at all with no control to show", async () => {
    // Not a git checkout, on the only (primary) environment.
    state.serverThread = {
      environmentId: ENV,
      id: THREAD,
      projectId: CUE.id,
      worktreePath: null,
    };
    await render(<CueComposerContextRow {...rowProps({ isGitRepo: false })} />);
    expect(container.querySelector("[data-composer-context-row]")).toBeNull();

    // The scratch folder shows no checkout, even when it is a repository.
    state.serverThread = { ...state.serverThread, projectId: SCRATCH.id };
    await render(<CueComposerContextRow {...rowProps()} />);
    expect(container.querySelector("[data-composer-context-row]")).toBeNull();
  });

  it("leaves the projects and the panel toggles to the header", async () => {
    state.serverThread = {
      environmentId: ENV,
      id: THREAD,
      projectId: CUE.id,
      worktreePath: null,
      linkedProjectIds: [KV.id],
    };
    await render(<CueComposerContextRow {...rowProps()} />);
    expect(container.querySelector("[data-composer-context-row]")).not.toBeNull();
    expect(container.querySelector('[data-testid="favicon"]')).toBeNull();
    expect(byLabel("Toggle right panel")).toBeNull();
    expect(byLabel("Toggle thread details panel")).toBeNull();
  });

  it("shows the folder instead of the checkout for a chat its own sidebar section lists", async () => {
    const studioThreadId = ThreadId.make("thread-studio");
    state.serverThread = {
      environmentId: ENV,
      id: studioThreadId,
      projectId: CUE.id,
      worktreePath: null,
    };

    const releaseClaim = claimSidebarThreads("test:studio", [
      scopedThreadKey(scopeThreadRef(ENV, studioThreadId)),
    ]);
    try {
      await render(
        <CueComposerContextRow {...rowProps({ threadId: studioThreadId, envLocked: true })} />,
      );
      expect(container.querySelector("[data-thread-folder]")?.textContent).toBe(CUE.workspaceRoot);
      expect(container.querySelector('[data-testid="branch-selector"]')).toBeNull();
    } finally {
      releaseClaim();
    }
  });

  it("shows the machine picker with Add to another machine on a single-machine project draft", async () => {
    const vps = EnvironmentId.make("env-vps");
    state.draftThread = { environmentId: ENV, projectId: CUE.id, worktreePath: null };
    state.environments = [{ environmentId: ENV }, { environmentId: vps }];
    state.addTargets = [{ environmentId: vps, label: "VPS", machine: "server" }];
    await render(
      <CueComposerContextRow
        {...rowProps({
          draftId: "draft-clone" as never,
          availableEnvironments: [
            {
              environmentId: ENV,
              projectId: CUE.id as never,
              label: "Luke's MacBook Pro",
              isPrimary: true,
              machine: "laptop",
            },
          ],
        })}
      />,
    );

    const hostTrigger = container.querySelector('[aria-label="Run on"]')!;
    expect(visibleText(hostTrigger)).toBe("Luke's MacBook Pro");
    await click(hostTrigger);
    await click(optionByText("Add to another machine")!);
    expect(state.openAddProjectToMachine).toHaveBeenCalledWith({
      projectRef: { environmentId: ENV, projectId: CUE.id },
      targetEnvironmentId: null,
    });
  });

  it("lets a scratch draft switch machines when multiple environments exist", async () => {
    const vps = EnvironmentId.make("env-vps");
    state.draftThread = { environmentId: ENV, projectId: SCRATCH.id, worktreePath: null };
    state.environments = [{ environmentId: ENV }, { environmentId: vps }];
    const onEnvironmentChange = vi.fn();
    await render(
      <CueComposerContextRow
        {...rowProps({
          draftId: "draft-scratch" as never,
          isGitRepo: false,
          onEnvironmentChange,
          availableEnvironments: [
            {
              environmentId: ENV,
              projectId: SCRATCH.id as never,
              label: "Luke's MacBook Pro",
              isPrimary: true,
              machine: "laptop",
            },
            {
              environmentId: vps,
              projectId: null,
              label: "VPS",
              isPrimary: false,
              machine: "server",
            },
          ],
        })}
      />,
    );

    expect(container.querySelector('[data-testid="branch-selector"]')).toBeNull();
    const hostTrigger = container.querySelector('[aria-label="Run on"]')!;
    await click(hostTrigger);
    await click(optionByText("VPS")!);
    expect(onEnvironmentChange).toHaveBeenCalledWith(vps);
  });
});

describe("with the upstream surface", () => {
  it("keeps upstream's context strip and its shortcut scope", async () => {
    state.surface = "upstream";
    state.draftThread = { environmentId: ENV, projectId: CUE.id, worktreePath: null };
    expect(showsCueComposerContextRow()).toBe(false);

    await render(
      <div data-chat-composer-stack="true">
        <div data-slot="composer-shell">
          <form />
          <BranchToolbar
            environmentId={ENV}
            threadId={THREAD}
            projectId={CUE.id as never}
            worktreePath={null}
            isServerThread={false}
            showGitControls
            draftId={"draft-4" as never}
            onEnvModeChange={vi.fn()}
            envMode="local"
            startFromOrigin={false}
            onStartFromOriginChange={vi.fn()}
            envLocked={false}
          />
        </div>
      </div>,
    );
    const strip = container.querySelector('[data-slot="composer-context-strip"]');
    expect(strip?.textContent).toContain("Current checkout");
    expect(
      container.querySelector('[data-testid="branch-selector"]')?.getAttribute("data-pr-badge"),
    ).toBe("true");
    const form = container.querySelector("form");
    expect(composerShortcutScope(form)?.getAttribute("data-slot")).toBe("composer-shell");

    state.surface = "cue";
    expect(composerShortcutScope(form)?.getAttribute("data-chat-composer-stack")).toBe("true");
  });
});
