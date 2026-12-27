import {
  act,
  useImperativeHandle,
  useLayoutEffect,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  deriveContextWindowDisplay,
  deriveLatestContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ServerConfig,
} from "@t3tools/contracts";

const state = vi.hoisted(() => ({
  keyboard: { isVisible: true, height: 300 },
  focused: true,
  back: null as (() => boolean) | null,
  freshContext: false,
  alert: vi.fn(),
}));
type NativeNode = {
  measureInWindow: (visit: (x: number, y: number, width: number, height: number) => void) => void;
};
type NativeProps = {
  children?: ReactNode;
  ref?: Ref<NativeNode>;
  onPress?: () => void;
  onLayout?: () => void;
  accessibilityLabel?: string;
  accessibilityState?: { expanded?: boolean };
  accessible?: boolean;
  importantForAccessibility?: string;
  accessibilityElementsHidden?: boolean;
  className?: string;
  style?: CSSProperties;
};
const node = {
  measureInWindow: (visit: (x: number, y: number, width: number, height: number) => void) =>
    visit(0, 0, 400, 800),
};

vi.mock("react-native", () => ({
  View: (props: NativeProps) => {
    useImperativeHandle(props.ref, () => node, []);
    useLayoutEffect(() => {
      props.onLayout?.();
    }, []);
    return (
      <div
        data-accessibility={props.importantForAccessibility}
        data-hidden={props.accessibilityElementsHidden || undefined}
      >
        {props.children}
      </div>
    );
  },
  Pressable: (props: NativeProps) => {
    useImperativeHandle(props.ref, () => node, []);
    return (
      <button
        type="button"
        aria-label={props.accessibilityLabel}
        aria-expanded={props.accessibilityState?.expanded}
        data-backdrop={props.accessible === false || undefined}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    );
  },
  ScrollView: (props: NativeProps) => <div>{props.children}</div>,
  AccessibilityInfo: { setAccessibilityFocus: () => {} },
  findNodeHandle: () => 1,
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
}));
vi.mock("react-native-svg", () => ({
  default: ({
    children,
    width,
    height,
  }: {
    children?: ReactNode;
    width?: number;
    height?: number;
  }) => (
    <svg data-width={width} data-height={height}>
      {children}
    </svg>
  ),
  Circle: ({
    color,
    colorClassName,
    strokeDashoffset,
  }: {
    color?: string;
    colorClassName?: string;
    strokeDashoffset?: number;
  }) => <circle data-stroke={colorClassName ?? color} data-dashoffset={strokeDashoffset} />,
}));
vi.mock("uniwind", () => ({
  withUniwind: <T,>(Component: T) => Component,
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => state.focused }));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: NativeProps) => {
      useLayoutEffect(() => {
        props.onLayout?.();
      }, []);
      return <div style={props.style}>{props.children}</div>;
    },
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: <T,>(select: (value: typeof state.keyboard) => T) => select(state.keyboard),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("../../components/ComposerSurface", () => ({
  useComposerChrome: () => ({ borderRadius: 27, controlSize: "regular" }),
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16 }),
}));
vi.mock("../../lib/modelOptions", () => ({
  isModelSelectionUnavailable: () => false,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  useComposerDraftSettings: () => ({ freshContext: state.freshContext }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: NativeProps) => (
    <span className={props.className} style={props.style}>
      {props.children}
    </span>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: state.alert }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: (props: NativeProps) => (
    <button type="button" aria-label={props.accessibilityLabel} onClick={props.onPress}>
      Close
    </button>
  ),
}));
vi.mock("../../state/use-thread-detail", () => ({ useQuietThreadStructure: () => null }));
vi.mock("./ComposerCommandPopover", () => ({
  ComposerCommandPopover: () => <div>Command suggestions</div>,
}));
vi.mock("./ComposerPopoverAnchor", () => ({
  ComposerPopoverAnchor: (props: NativeProps) => <>{props.children}</>,
}));
vi.mock("../../lib/backHandler", () => ({
  useHardwareBack: (_active: boolean, back: () => boolean) => {
    useLayoutEffect(() => {
      state.back = back;
      return () => {
        state.back = null;
      };
    }, [back]);
  },
}));
vi.mock(import("@t3tools/client-runtime/state/context-window"), { spy: true });

import { OverlayPortalHost } from "../../components/ui/OverlayPortal";
import { ComposerContextUsage, contextUsageProps, type UsageProps } from "./ComposerContextUsage";

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
const defaultThread = {
  environmentId: EnvironmentId.make("local"),
  id: ThreadId.make("thread-1"),
  projectId: "project-1",
  modelSelection: selection,
} as NonNullable<UsageProps["thread"]>;

function readyUsage(
  usedTokens = 42_000,
  maxTokens: number | null = 100_000,
  extra: Partial<OrchestrationV2ProviderTurnTokenUsage> = {},
) {
  const usage = deriveLatestContextWindowSnapshot([], {
    usedTokens,
    maxTokens,
    modelSelection: selection,
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  })!;
  vi.mocked(deriveContextWindowDisplay).mockReturnValue({ status: "ready", usage });
}

const commandMenu = {
  trigger: { kind: "pull-request" as const, query: "", rangeStart: 0, rangeEnd: 1 },
  items: [],
  isLoading: false,
  error: null,
  onSelect: () => {},
};

const initialProps: UsageProps = {
  thread: defaultThread,
  draftKey: "local:thread-1",
  draftText: "#",
  hidden: false,
};

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.focused = true;
  state.keyboard = { isVisible: true, height: 300 };
  state.back = null;
  state.freshContext = false;
  state.alert.mockReset();
  readyUsage();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let props: UsageProps = initialProps;
  const render = () =>
    act(() =>
      root.render(
        <OverlayPortalHost>
          <ComposerContextUsage.Suggestions menu={commandMenu} hidden={props.hidden} />
          <ComposerContextUsage {...props} />
        </OverlayPortalHost>,
      ),
    );
  render();
  return {
    container,
    get trigger() {
      return container.querySelector<HTMLButtonElement>('button[aria-label^="Context"]')!;
    },
    open: () =>
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label^="Context"]')!.click(),
      ),
    update(next: Partial<UsageProps>) {
      props = { ...props, ...next };
      render();
    },
    rerender: render,
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("opens an in-window detail panel while keeping decoupled suggestions mounted beneath", () => {
  using fixture = setup();
  const trigger = fixture.trigger;
  expect(fixture.container.textContent).toContain("Command suggestions");
  expect(fixture.container.textContent).toContain("42%");
  fixture.open();
  expect(fixture.trigger.getAttribute("aria-expanded")).toBe("true");
  expect(fixture.container.textContent).toContain("42,000 / 100,000 tokens");
  expect(fixture.container.textContent).toContain("42% used");
  expect(fixture.container.textContent).toContain("58,000 tokens remaining");
  expect(
    fixture.container.querySelector('[data-accessibility="no-hide-descendants"]'),
  ).not.toBeNull();
  expect(fixture.container.querySelector('[data-hidden="true"]')).not.toBeNull();
  expect(state.keyboard.isVisible).toBe(true);
  act(() => fixture.container.querySelector<HTMLButtonElement>("[data-backdrop]")!.click());
  expect(fixture.container.textContent).not.toContain("42,000 / 100,000 tokens");
  expect(fixture.container.textContent).toContain("Command suggestions");
  expect(state.back).toBeNull();
  expect(fixture.container.querySelector('[data-accessibility="no-hide-descendants"]')).toBeNull();
  expect(fixture.container.querySelector('[data-hidden="true"]')).toBeNull();
  expect(fixture.trigger).toBe(trigger);
});

it.each(["draftText", "draftKey", "hidden", "blur", "keyboard"] as const)(
  "closes details when %s changes",
  (change) => {
    using fixture = setup();
    fixture.open();
    if (change === "draftText") fixture.update({ draftText: "#1" });
    if (change === "draftKey") fixture.update({ draftKey: "two" });
    if (change === "hidden") fixture.update({ hidden: true });
    if (change === "blur") {
      state.focused = false;
      fixture.rerender();
    }
    if (change === "keyboard") {
      state.keyboard = { isVisible: false, height: 0 };
      fixture.rerender();
    }
    expect(fixture.container.textContent).not.toContain("42,000 / 100,000 tokens");
    expect(fixture.trigger.getAttribute("aria-expanded")).toBe("false");
  },
);

it("consumes Android back without leaving the conversation", () => {
  using fixture = setup();
  fixture.open();
  act(() => expect(state.back?.()).toBe(true));
  expect(fixture.container.textContent).not.toContain("42,000 / 100,000 tokens");
  expect(fixture.container.textContent).toContain("Command suggestions");
});

it("closes after a keyboard shown while details were open is hidden", () => {
  using fixture = setup();
  state.keyboard = { isVisible: false, height: 0 };
  fixture.rerender();
  fixture.open();
  state.keyboard = { isVisible: true, height: 300 };
  fixture.rerender();
  state.keyboard = { isVisible: false, height: 0 };
  fixture.rerender();
  expect(fixture.trigger.getAttribute("aria-expanded")).toBe("false");
});

it("hides when unavailable, shows -- when updating or unbounded, and synchronizes threshold colors", () => {
  using fixture = setup();
  const threadForStep = (step: number) => ({
    ...defaultThread,
    modelSelection: { ...selection, model: `test-${step}` },
  });
  vi.mocked(deriveContextWindowDisplay).mockClear();
  fixture.update({ draftText: "#typed" });
  expect(deriveContextWindowDisplay).not.toHaveBeenCalled();

  vi.mocked(deriveContextWindowDisplay).mockReturnValue({ status: "unavailable", usage: null });
  fixture.update({ thread: threadForStep(1) });
  expect(fixture.container.querySelector('button[aria-label^="Context"]')).toBeNull();
  expect(fixture.container.textContent).toContain("Command suggestions");

  vi.mocked(deriveContextWindowDisplay).mockReturnValue({ status: "updating", usage: null });
  fixture.update({ thread: threadForStep(2) });
  expect(fixture.trigger.getAttribute("aria-label")).toBe("Context updating");
  expect(fixture.trigger.textContent).toBe("--");
  expect(fixture.trigger.querySelectorAll("circle")).toHaveLength(1);

  readyUsage(85_000);
  fixture.update({ thread: threadForStep(3) });
  expect(fixture.trigger.textContent).toBe("85%");
  expect(fixture.trigger.querySelectorAll("circle")[1]?.getAttribute("data-stroke")).toBe(
    "accent-warning-foreground",
  );
  expect(fixture.trigger.querySelector("span")?.className).toContain("text-warning-foreground");

  readyUsage(100_000);
  fixture.update({ thread: threadForStep(4) });
  expect(fixture.trigger.textContent).toBe("100%");
  expect(fixture.trigger.querySelectorAll("circle")[1]?.getAttribute("data-stroke")).toBe(
    "accent-danger-foreground",
  );
  expect(fixture.trigger.querySelector("span")?.className).toContain("text-danger-foreground");
  expect((fixture.trigger.querySelector("span") as HTMLElement).style.fontSize).toBe("6px");
});

it("gates Compact context on provider health, queue, and fresh session and alerts on failure", async () => {
  using fixture = setup();
  const onSendCommand = vi.fn<() => Promise<unknown>>(async () => "msg-1");
  readyUsage(60_000, 100_000, {
    inputTokens: 45_000,
    cachedInputTokens: 15_000,
    outputTokens: 15_000,
    autoCompactThreshold: 80_000,
  });
  const makeServerConfig = (status: "ready" | "error") =>
    ({
      providers: [
        {
          instanceId: selection.instanceId,
          installed: true,
          status,
          auth: { status: "authenticated" },
          slashCommands: [{ name: "compact", description: "Compact" }],
        },
      ],
    }) as unknown as ServerConfig;

  fixture.update(
    contextUsageProps(
      {
        environmentId: EnvironmentId.make("local"),
        selectedThread: { ...defaultThread, modelSelection: { ...selection, model: "compact" } },
        hidden: false,
        serverConfig: makeServerConfig("error"),
        projectCwd: "/repo",
        hasCompactableConversation: true,
        canOperateThread: true,
        connectionState: "connected",
        queueCount: 0,
        onResumeQueue: null,
        activeThreadBusy: false,
        redirectsApproval: false,
        onSendCommand,
      },
      "unsent draft text",
      false,
    ),
  );
  fixture.open();
  expect(
    Array.from(fixture.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Compact context",
    ),
  ).toBeUndefined();

  state.freshContext = true;
  fixture.update({
    compaction: {
      serverConfig: makeServerConfig("ready"),
      projectCwd: "/repo",
      hasCompactableConversation: true,
      disabled: false,
      onSendCommand,
    },
  });
  const freshSessionDisabled = Array.from(fixture.container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Compact context",
  )!;
  expect(freshSessionDisabled.disabled).toBe(true);

  state.freshContext = false;
  onSendCommand.mockRejectedValueOnce(new Error("SQLite busy"));
  fixture.rerender();
  const enabledButton = Array.from(fixture.container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Compact context",
  )!;
  expect(enabledButton.disabled).toBe(false);
  await act(async () => enabledButton.click());
  expect(onSendCommand).toHaveBeenCalledWith("/compact");
  expect(fixture.trigger.getAttribute("aria-expanded")).toBe("false");
  expect(state.alert).toHaveBeenCalledWith("Context compaction failed", "SQLite busy");
});

it("toggles details closed on a second activation", () => {
  using fixture = setup();
  fixture.open();
  act(() => fixture.trigger.click());
  expect(fixture.trigger.getAttribute("aria-expanded")).toBe("false");
  expect(state.keyboard.isVisible).toBe(true);
});
