import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock(import("~/env"), () => ({ isElectron: true }));

import { RightPanelTabs } from "../RightPanelTabs";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { RightPanelSurfaceContent } from "../chat/RightPanelSurfaceContent";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { act, fakeTimers, render } from "../../../test/render";
import { useToolbox } from "./toolboxStore";

const uuidV7Pattern = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const THREAD_REF = scopeThreadRef(EnvironmentId.make("env-tools"), ThreadId.make("thread-tools"));
const OTHER_THREAD_REF = scopeThreadRef(
  EnvironmentId.make("env-tools"),
  ThreadId.make("thread-other"),
);

const EXPECTED_TOOL_NAMES = [
  "Base64",
  "JSON",
  "URL parameters",
  "Unix timestamp",
  "UUID v7",
  "Cron expression",
  "Text diff",
  "Password generator",
  "Data storage",
  "Subnet calculator",
];

function DesktopRightPanelHarness({
  visible = true,
  hidden = false,
  threadRef = THREAD_REF,
}: {
  visible?: boolean;
  hidden?: boolean;
  threadRef?: typeof THREAD_REF;
}) {
  const panelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, threadRef),
  );
  const activeSurface =
    panelState.surfaces.find((surface) => surface.id === panelState.activeSurfaceId) ?? null;
  const noop = () => {};
  return (
    <HiddenThreadContext value={hidden}>
      <div className="flex h-dvh w-full">
        <RightPanelTabs
          mode="embedded"
          open={visible}
          keybindings={[]}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: false,
            isWeb: false,
            isDesktop: true,
          })}
          surfaces={panelState.surfaces}
          environmentId={threadRef.environmentId}
          activeSurfaceId={panelState.activeSurfaceId}
          pendingSurfaceIds={new Set()}
          previewSessions={{}}
          desktopByTabId={{}}
          terminalLabelsById={new Map()}
          onActivate={(surface) =>
            useRightPanelStore.getState().activateSurface(threadRef, surface.id)
          }
          onCloseSurface={(surface) =>
            useRightPanelStore.getState().closeSurface(threadRef, surface.id)
          }
          onCloseSelectedSurfaces={(surfaces) =>
            useRightPanelStore.getState().closeSurfaces(
              threadRef,
              surfaces.map((surface) => surface.id),
            )
          }
          onCloseOtherSurfaces={(surface) =>
            useRightPanelStore.getState().closeOtherSurfaces(threadRef, surface.id)
          }
          onCloseSurfacesToRight={(surface) =>
            useRightPanelStore.getState().closeSurfacesToRight(threadRef, surface.id)
          }
          onCloseAllSurfaces={() => useRightPanelStore.getState().closeAllSurfaces(threadRef)}
          onCopyFilePath={noop}
          onAddBrowser={noop}
          onAddBrowserInProfile={noop}
          onAddTerminal={noop}
          onAddDiff={noop}
          onAddFiles={noop}
          onAddPullRequest={noop}
          onAddPullRequests={noop}
          onAddDevice={noop}
          onAddSideChat={noop}
          onAddTool={(tool) => useRightPanelStore.getState().openTool(threadRef, tool)}
          browserAvailable
          terminalAvailable={false}
          diffAvailable={false}
          filesAvailable={false}
          pullRequestAvailable={false}
          pullRequestsAvailable={false}
          deviceAvailable
          sideChatAvailable
        >
          <RightPanelSurfaceContent
            surface={activeSurface}
            surfaces={panelState.surfaces}
            activeSurfaceId={panelState.activeSurfaceId}
            threadRef={threadRef}
            environmentId={threadRef.environmentId}
            visible={visible}
            composerDraftTarget={threadRef}
            keybindings={[]}
            configuredPreviewUrls={[]}
            workspaceMutationId={null}
            workspaceRevision={null}
            getShortcutContext={() => ({
              terminalFocus: false,
              terminalOpen: false,
              previewFocus: false,
              previewOpen: false,
              isWeb: false,
              isDesktop: true,
            })}
            onSendAnnotation={noop}
            onCloseSurface={(surface) =>
              useRightPanelStore.getState().closeSurface(threadRef, surface.id)
            }
            sideChatParentPanel={{
              hostRef: threadRef,
              openToolDiff: noop,
              runShellCommand: noop,
            }}
            terminal={{
              launchContext: null,
              keybindings: [],
              onAddTerminalContext: noop,
              onSplitTerminal: noop,
              onSplitTerminalVertical: noop,
              onNewTerminal: noop,
              onActiveTerminalChange: noop,
              onCloseTerminal: noop,
            }}
            pullRequest={{
              capabilityKnown: true,
              supported: false,
              projectId: null,
              pullRequests: [],
              linkedPullRequest: null,
              branchPullRequest: null,
              onBack: undefined,
            }}
            issuesSupported={false}
            files={{
              projectName: null,
              workspaceRoot: undefined,
              availableEditors: [],
              pendingSurfaceIds: new Set(),
              onOpenFile: noop,
              onPendingChange: noop,
            }}
          />
        </RightPanelTabs>
      </div>
    </HiddenThreadContext>
  );
}

function resetStores() {
  useToolbox.setState(useToolbox.getInitialState());
  useRightPanelStore.setState({ byThreadKey: {} });
}

describe("Desktop developer tools in Right Panel", () => {
  it("lists all 10 developer tools individually below Side chat in empty state and + menu, with conflict-free shortcuts", async () => {
    resetStores();
    await using screen = await render(<DesktopRightPanelHarness />);

    const launcher = screen.getByRole("group", { name: "Open a surface" });
    expect(launcher.element().getAttribute("data-surface-launcher-keys")).toBe("BMS");
    const launcherLabels = Array.from(
      launcher.element().querySelectorAll("button, [role='button']"),
    ).map((node) => node.textContent?.replace(/[BTFDPLMS]$/, "").trim());
    const sideChatIdx = launcherLabels.indexOf("Side chat");
    expect(sideChatIdx).toBeGreaterThan(-1);
    expect(launcherLabels.slice(sideChatIdx + 1)).toEqual(EXPECTED_TOOL_NAMES);

    await screen.getByRole("button", { name: "Add panel surface" }).click();
    const menuItems = page.getByRole("menuitem").all();
    const menuLabels = menuItems.map((item) =>
      item
        .element()
        .textContent?.replace(/[BTFDPLMS]$/, "")
        .trim(),
    );
    const menuSideChatIdx = menuLabels.indexOf("Side chat");
    expect(menuSideChatIdx).toBeGreaterThan(-1);
    expect(menuLabels.slice(menuSideChatIdx + 1)).toEqual(EXPECTED_TOOL_NAMES);

    await page.getByRole("menuitem", { name: "Base64", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Base64", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Input" })).toBeVisible();

    await screen.getByRole("button", { name: "Close Base64" }).click();
    const emptyLauncher = screen.getByRole("group", { name: "Open a surface" });
    (emptyLauncher.element() as HTMLElement).focus();
    for (let step = 0; step < 4; step++) await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("button", { name: "Base64", exact: true })).toBeVisible();
  });

  it("retains drafts across tab closes and discards generated passwords on tab switch, close, or hide", async () => {
    resetStores();
    useRightPanelStore.getState().openTool(THREAD_REF, "base64");
    await using screen = await render(<DesktopRightPanelHarness />);

    await screen.getByRole("textbox", { name: "Input" }).fill("工具");
    await screen.getByRole("button", { name: "Encode" }).click();
    await expect.element(screen.getByText("5bel5YW3")).toBeVisible();
    await screen.getByRole("button", { name: "Close Base64" }).click();
    await screen.getByRole("button", { name: "Base64", exact: true }).click();
    await expect.element(screen.getByRole("textbox", { name: "Input" })).toHaveValue("工具");

    await screen.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: "Password generator", exact: true }).click();
    const generate = screen.getByRole("button", { name: "Generate password" });
    const copyButton = screen.getByRole("button", { name: "Copy", exact: true });
    await generate.click();
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await copyButton.click();
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(copy).toHaveBeenCalledTimes(1);

    await screen.getByRole("button", { name: "Base64", exact: true }).click();
    await screen.getByRole("button", { name: "Password generator", exact: true }).click();
    await expect.element(copyButton).not.toBeInTheDocument();

    await generate.click();
    await expect.element(copyButton).toBeVisible();
    await screen.rerender(<DesktopRightPanelHarness visible={false} />);
    await screen.rerender(<DesktopRightPanelHarness visible />);
    await expect.element(copyButton).not.toBeInTheDocument();

    await generate.click();
    await expect.element(copyButton).toBeVisible();
    await screen.rerender(<DesktopRightPanelHarness hidden />);
    await screen.rerender(<DesktopRightPanelHarness hidden={false} />);
    await expect.element(copyButton).not.toBeInTheDocument();

    useRightPanelStore.getState().openTool(OTHER_THREAD_REF, "password");
    await generate.click();
    await expect.element(copyButton).toBeVisible();
    await screen.rerender(<DesktopRightPanelHarness threadRef={OTHER_THREAD_REF} />);
    await expect.element(copyButton).not.toBeInTheDocument();

    await screen.rerender(<DesktopRightPanelHarness threadRef={THREAD_REF} />);
    await generate.click();
    await screen.getByRole("button", { name: "Close Password generator" }).click();
    await screen.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: "Password generator", exact: true }).click();
    await expect.element(copyButton).not.toBeInTheDocument();
  });

  it("renders Text diff inline inside its right-panel tab without a modal dialog", async () => {
    resetStores();
    const originalSize = { width: window.innerWidth, height: window.innerHeight };
    try {
      await page.viewport(1280, 850);
      useRightPanelStore.getState().openTool(THREAD_REF, "diff");
      await using screen = await render(<DesktopRightPanelHarness />);

      expect(page.getByRole("dialog").query()).toBeNull();
      const before = screen.getByRole("textbox", { name: "Original text" });
      const after = screen.getByRole("textbox", { name: "Revised text" });
      const compare = screen.getByRole("button", { name: "Compare", exact: true });
      await before.fill("  config: true\n");
      await after.fill("    config: true\n");
      expect(after.element().getBoundingClientRect().left).toBeGreaterThanOrEqual(
        before.element().getBoundingClientRect().right,
      );
      await compare.click();
      const viewer = screen.getByRole("region", { name: "Text diff" });
      await expect.element(viewer.getByText("config: true", { exact: true }).last()).toBeVisible();
      await vi.waitFor(() => {
        const diff = viewer.element().querySelector("diffs-container")?.shadowRoot;
        expect(
          diff?.querySelector('[data-line][data-line-type="change-deletion"]')?.textContent,
        ).toContain("  config: true");
        expect(
          diff?.querySelector('[data-line][data-line-type="change-addition"]')?.textContent,
        ).toContain("    config: true");
      });

      await page.viewport(390, 700);
      await vi.waitFor(() =>
        expect(after.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
          before.element().getBoundingClientRect().bottom,
        ),
      );
      await after.fill("  config: true\n");
      await expect.element(viewer).not.toBeInTheDocument();
      await compare.click();
      await expect.element(screen.getByText("The texts are identical.")).toBeVisible();
    } finally {
      await page.viewport(originalSize.width, originalSize.height);
    }
  });

  it("initializes Unix timestamp, runs clock ticks, and cleans up interval on tab switch", async () => {
    resetStores();
    await using screen = await render(<DesktopRightPanelHarness />);
    using _clock = fakeTimers();
    const at = (seconds: number) => vi.setSystemTime(seconds * 1000);
    at(2000000000);
    using clearIntervalSpy = vi.spyOn(window, "clearInterval");

    await screen.getByRole("button", { name: "Unix timestamp", exact: true }).click();
    const clock = (value: string) => screen.getByText(value, { exact: true });
    const tick = () => act(() => vi.advanceTimersByTimeAsync(1000));
    await expect
      .element(screen.getByRole("textbox", { name: "Unix timestamp" }))
      .toHaveValue("2000000000");
    await tick();
    await expect.element(clock("2000000001")).toBeVisible();
    await screen.getByRole("button", { name: "Stop", exact: true }).click();
    await tick();
    await expect.element(clock("2000000001")).toBeVisible();
    at(2000000002);
    await screen.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.element(clock("2000000002")).toBeVisible();
    at(2000000003);
    await screen.getByRole("button", { name: "Start", exact: true }).click();
    await tick();
    await expect.element(clock("2000000004")).toBeVisible();

    const clearsBeforeSwitch = clearIntervalSpy.mock.calls.length;
    await screen.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: "UUID v7", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Generate UUID v7" })).toBeVisible();
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeSwitch);
  });

  it("supports UUID v7 batch generation and Cron expression editing", async () => {
    resetStores();
    useRightPanelStore.getState().openTool(THREAD_REF, "uuid");
    await using screen = await render(<DesktopRightPanelHarness />);

    const generate = screen.getByRole("button", { name: "Generate UUID v7" });
    await screen.getByRole("spinbutton").fill("3");
    await generate.click();
    const ids = (screen.getByLabelText("Result").element().textContent ?? "").split("\n");
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(id).toMatch(uuidV7Pattern);

    await screen.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: "Cron expression", exact: true }).click();
    const input = screen.getByRole("textbox", { name: "Cron expression" });
    await expect.element(input).toHaveValue("* * * * * ?");
    await input.fill("0 0 0 1 JAN ? 2099");
    await screen.getByRole("button", { name: "Parse expression" }).click();
    await screen.getByRole("combobox", { name: "Time zone" }).fill("Asia/Shanghai");
    await expect.element(screen.getByRole("listitem")).toBeVisible();
    expect(screen.container.querySelector("time")?.dateTime).toBe("2098-12-31T16:00:00.000Z");
  });

  it("converts data storage units live across binary and decimal bases with copy and validation", async () => {
    resetStores();
    useRightPanelStore.getState().openTool(THREAD_REF, "datastore");
    await using screen = await render(<DesktopRightPanelHarness />);

    const gbInput = screen.getByRole("textbox", { name: "GB (GiB)" });
    await gbInput.fill("1");
    await expect.element(screen.getByRole("textbox", { name: "MB (MiB)" })).toHaveValue("1024");
    await expect
      .element(screen.getByRole("textbox", { name: "Byte (B)" }))
      .toHaveValue("1073741824");

    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await screen.getByRole("button", { name: "Copy MB (MiB)" }).click();
    expect(copy).toHaveBeenCalledWith("1024");

    await screen.getByRole("button", { name: "Decimal (1000)" }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "MB", exact: true }))
      .toHaveValue("1000");
    await expect
      .element(screen.getByRole("textbox", { name: "Byte (B)" }))
      .toHaveValue("1000000000");

    await screen.getByRole("textbox", { name: "GB", exact: true }).fill("-5");
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Enter a non-negative number.");

    await screen.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.element(screen.getByRole("textbox", { name: "GB", exact: true })).toHaveValue("");
    expect(screen.getByRole("alert").query()).toBeNull();
  });

  it("calculates IPv4 subnets, sizes required hosts, splits with pagination, and converts IPv4 bases", async () => {
    resetStores();
    useRightPanelStore.getState().openTool(THREAD_REF, "subnet");
    await using screen = await render(<DesktopRightPanelHarness />);

    const cidrSection = screen.getByRole("region", { name: "IPv4 / CIDR calculator" });
    const ipInput = cidrSection.getByRole("textbox", { name: "IPv4 address (or IP/CIDR)" });
    await ipInput.fill("");
    await userEvent.type(ipInput, "10.0.0.25/24");
    await expect.element(ipInput).toHaveValue("10.0.0.25/24");
    await expect
      .element(cidrSection.getByRole("textbox", { name: "CIDR prefix" }))
      .toHaveValue("24");
    await expect.element(cidrSection.getByText("10.0.0.0/24")).toBeVisible();

    await ipInput.fill("10.0.0.5/31");
    await expect
      .element(cidrSection.getByRole("textbox", { name: "CIDR prefix" }))
      .toHaveValue("31");
    await expect
      .element(cidrSection.getByRole("textbox", { name: "Subnet mask" }))
      .toHaveValue("255.255.255.254");
    await expect.element(cidrSection.getByText("2 (RFC 3021 point-to-point)")).toBeVisible();

    await cidrSection.getByRole("textbox", { name: "Subnet mask" }).fill("255.0.255.0");
    await expect
      .element(cidrSection.getByRole("alert"))
      .toHaveTextContent("Enter a contiguous IPv4 subnet mask.");

    await ipInput.fill("192.168.0.0/24");

    const sizing = screen.getByRole("region", { name: "Mask and host sizing" });
    await sizing.getByRole("textbox", { name: "Required hosts" }).fill("50");
    await expect.element(sizing.getByRole("textbox", { name: "CIDR prefix" })).toHaveValue("26");
    await expect
      .element(sizing.getByRole("textbox", { name: "Subnet mask" }))
      .toHaveValue("255.255.255.192");
    await expect
      .element(sizing.getByRole("textbox", { name: "Wildcard mask" }))
      .toHaveValue("0.0.0.63");

    await sizing.getByRole("textbox", { name: "Subnet mask" }).fill("");
    await expect.element(sizing.getByRole("textbox", { name: "CIDR prefix" })).toHaveValue("");
    await expect.element(sizing.getByRole("button", { name: "Copy Subnet mask" })).toBeDisabled();
    await sizing.getByRole("textbox", { name: "Subnet mask" }).fill("255.0.255.0");
    await expect.element(sizing.getByRole("alert")).toBeVisible();
    await expect.element(sizing.getByRole("textbox", { name: "Wildcard mask" })).toHaveValue("");
    await expect.element(sizing.getByRole("button", { name: "Copy Wildcard mask" })).toBeDisabled();

    const splitter = screen.getByRole("region", { name: "Subnet splitter" });
    await splitter.getByRole("textbox", { name: "Subnet count" }).fill("64");
    await expect.element(splitter.getByText("Page 1 of 3")).toBeVisible();
    await splitter.getByRole("button", { name: "Next", exact: true }).click();
    await expect.element(splitter.getByText("Page 2 of 3")).toBeVisible();

    const converter = screen.getByRole("region", { name: "IPv4 base converter" });
    await converter.getByRole("textbox", { name: "Hexadecimal" }).fill("0x08080808");
    await expect
      .element(converter.getByRole("textbox", { name: "Dotted decimal" }))
      .toHaveValue("8.8.8.8");
    await expect
      .element(converter.getByRole("textbox", { name: "32-bit integer" }))
      .toHaveValue("134744072");
  });
});
