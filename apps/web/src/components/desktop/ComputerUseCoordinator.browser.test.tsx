import type {
  ComputerUseApprovalRequest,
  ComputerUseSnapshot,
  ComputerUseWindowCandidate,
  DesktopComputerUseBridge,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { act, render, stubGlobal } from "../../../test/render";
import { LabsSettingsPanel } from "../settings/LabsSettingsPanel";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { ComputerUseCoordinator } from "./ComputerUseCoordinator";

const caller = {
  sessionId: "native-1",
  kind: "native-codey",
  label: "Codey",
  threadId: "thread-7",
} as const;
const target = {
  pid: 101,
  processStartTimeMs: 2345,
  bundleId: "com.example.notes",
  appName: "Example Notes",
  windowId: 42,
  title: "Release notes",
} satisfies ComputerUseWindowCandidate;
const time = "2026-01-19T12:00:00.000Z";
const request = {
  requestId: "request-1",
  caller,
  requestedAccessLevel: "control",
  reason: "Review the release notes",
  createdAt: time,
  disclosureRequired: true,
} satisfies ComputerUseApprovalRequest;
const ready: ComputerUseSnapshot = {
  supported: true,
  unsupportedReason: null,
  enabled: true,
  hostConnected: true,
  supportsObserve: true,
  supportsControl: false,
  permissions: null,
  pendingRequest: null,
  activeGrant: null,
  stopPending: false,
  externalPairing: { activeCodeExpiresAt: null, activeConnections: [] },
};

function mockDesktop(initial: ComputerUseSnapshot) {
  let listener: ((snapshot: ComputerUseSnapshot) => void) | undefined;
  const bridge = {
    computerUseGetState: vi.fn(async () => initial),
    computerUseSetEnabled: vi.fn(async () => ready),
    computerUseRefreshPermissions: vi.fn(async () => ready),
    computerUseOpenSystemPermissionSettings: vi.fn(async () => {}),
    computerUseListEligibleWindows: vi.fn(async () => [target]),
    computerUseApproveRequest: vi.fn<DesktopComputerUseBridge["computerUseApproveRequest"]>(
      async () => ready,
    ),
    computerUseDenyRequest: vi.fn<DesktopComputerUseBridge["computerUseDenyRequest"]>(
      async () => ready,
    ),
    computerUseStop: vi.fn(async () => ready),
    computerUseMintExternalPairing: vi.fn(async () => ({
      code: "test",
      expiresAt: time,
      commandHint: "",
    })),
    computerUseRevokeExternalSession: vi.fn(async () => ready),
    onComputerUseStateChanged(next) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } satisfies DesktopComputerUseBridge;
  return { bridge, emit: (snapshot: ComputerUseSnapshot) => act(() => listener?.(snapshot)) };
}

it("does not render desktop controls in a browser", async () => {
  using _bridge = stubGlobal("desktopBridge", undefined);
  await using screen = await render(<ComputerUseCoordinator />);
  expect(screen.container).toBeEmptyDOMElement();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("requires a specific window and acknowledgment, and can downgrade control to view", async () => {
  const { bridge } = mockDesktop({ ...ready, supportsControl: true, pendingRequest: request });
  using _bridge = stubGlobal("desktopBridge", bridge);
  await using _screen = await render(<ComputerUseCoordinator />);
  const dialog = page.getByRole("dialog", { name: "Approve Computer Use?" });
  await expect.element(dialog.getByText("Native Y3 Codey · Thread thread-7")).toBeVisible();
  await expect.element(dialog.getByText(request.reason)).toBeVisible();
  await expect.element(dialog.getByText("Requested access: View and control")).toBeVisible();
  const approve = dialog.getByRole("button", { name: "Approve" });
  const disclosure = dialog.getByRole("checkbox", { name: /I understand/ });
  await expect.element(approve).toBeDisabled();
  await expect.element(disclosure).toBeDisabled();
  const pickWindow = async () => {
    await dialog.getByRole("combobox", { name: "Target window" }).click();
    await page.getByRole("option", { name: "Example Notes: Release notes" }).click();
  };
  await pickWindow();
  await expect.element(approve).toBeDisabled();
  await disclosure.click();
  await expect.element(approve).toBeEnabled();
  await dialog.getByRole("button", { name: "Refresh list" }).click();
  await expect.element(approve).toBeDisabled();
  await pickWindow();
  await expect.element(disclosure).not.toBeChecked();
  const access = dialog.getByRole("combobox", { name: "Granted access" });
  await expect.element(access).toHaveTextContent("View only");
  await access.click();
  await page.getByRole("option", { name: "View and control" }).click();
  await expect.element(access).toHaveTextContent("View and control");
  await access.click();
  await page.getByRole("option", { name: "View only" }).click();
  await disclosure.click();
  await approve.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(bridge.computerUseApproveRequest).toHaveBeenCalledWith({
    requestId: request.requestId,
    target,
    accessLevel: "view",
    disclosureAcknowledged: true,
  });
});

it.each([false, true])(
  "only grants view without control capability (initial support: %s)",
  async (supportsControl) => {
    const { bridge, emit } = mockDesktop({ ...ready, supportsControl, pendingRequest: request });
    using _bridge = stubGlobal("desktopBridge", bridge);
    await using _screen = await render(<ComputerUseCoordinator />);
    const dialog = page.getByRole("dialog", { name: "Approve Computer Use?" });
    const access = dialog.getByRole("combobox", { name: "Granted access" });
    await dialog.getByRole("combobox", { name: "Target window" }).click();
    await page.getByRole("option", { name: "Example Notes: Release notes" }).click();
    if (supportsControl) {
      await access.click();
      await page.getByRole("option", { name: "View and control" }).click();
      await emit({ ...ready, pendingRequest: request });
    }
    await expect.element(access).toBeDisabled();
    await expect.element(access).toHaveTextContent("View only");
    await expect
      .element(page.getByRole("option", { name: "View and control" }))
      .not.toBeInTheDocument();
    await expect
      .element(
        dialog.getByText("Computer Use is read-only. Control actions are currently unavailable."),
      )
      .toBeVisible();
    await dialog.getByRole("checkbox", { name: /I understand/ }).click();
    await dialog.getByRole("button", { name: "Approve" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(bridge.computerUseApproveRequest).toHaveBeenCalledWith({
      requestId: request.requestId,
      target,
      accessLevel: "view",
      disclosureAcknowledged: true,
    });
  },
);

it("lets a local user deny an external request even when there are no eligible windows", async () => {
  const { bridge, emit } = mockDesktop(ready);
  bridge.computerUseListEligibleWindows.mockResolvedValue([]);
  using _bridge = stubGlobal("desktopBridge", bridge);
  await using _screen = await render(<ComputerUseCoordinator />);
  const external = {
    ...request,
    requestedAccessLevel: "view",
    caller: {
      sessionId: "stdio-1",
      kind: "external-stdio",
      label: "Example MCP",
      clientName: "Example MCP",
    },
  } as const;
  await emit({ ...ready, pendingRequest: external });
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("External MCP client · Example MCP")).toBeVisible();
  await expect.element(dialog.getByText(/No eligible windows are open/)).toBeVisible();
  await expect.element(dialog.getByRole("combobox", { name: "Granted access" })).toBeDisabled();
  await expect
    .element(dialog.getByRole("checkbox", { name: /the external MCP client/ }))
    .toBeDisabled();
  await dialog.getByRole("button", { name: "Deny" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(bridge.computerUseDenyRequest).toHaveBeenCalledWith({ requestId: request.requestId });
  expect(bridge.computerUseApproveRequest).not.toHaveBeenCalled();
});

it("keeps an external pairing code local to Labs and removes it after Stop", async () => {
  const expiry = "2026-01-19T12:01:00.000Z";
  const code = "one-time-test-code";
  const activePairing = {
    ...ready,
    externalPairing: { ...ready.externalPairing, activeCodeExpiresAt: expiry },
  };
  const { bridge, emit } = mockDesktop({ ...ready, enabled: false });
  bridge.computerUseSetEnabled.mockResolvedValue({ ...ready, supportsObserve: false });
  bridge.computerUseMintExternalPairing.mockImplementationOnce(async () => {
    await emit(activePairing);
    return { code, expiresAt: expiry, commandHint: "" };
  });
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(time));
  using _bridge = stubGlobal("desktopBridge", bridge);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <LabsSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/labs" },
  );
  const toggle = screen.getByRole("switch", { name: "macOS Computer Use (Experimental)" });
  await expect.element(toggle).not.toBeChecked();
  const mint = screen.getByRole("button", { name: "Generate one-time pairing code" });
  const readOnly = screen.getByText(
    "Computer Use is read-only until safe delivery of control actions in the background is verified.",
  );
  await expect.element(mint).not.toBeInTheDocument();
  await expect.element(readOnly).not.toBeInTheDocument();
  await emit({
    ...ready,
    enabled: false,
    hostConnected: false,
    unsupportedReason: "INSTALL_NOT_PROTECTED",
  });
  const diagnostic = screen.getByRole("alert");
  await expect.element(diagnostic.getByText(/Computer Use did not start/)).toBeVisible();
  await expect
    .element(diagnostic.getByText(/sudo chflags uchg "\/Applications\/Y3 Code\.app"/))
    .toBeVisible();
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  await expect
    .element(screen.getByText("Permissions probe only (window observation disabled)."))
    .toBeVisible();
  await expect.element(mint).not.toBeInTheDocument();
  await expect.element(readOnly).not.toBeInTheDocument();
  await emit(ready);
  await expect.element(readOnly).toBeVisible();
  await emit({ ...ready, supportsControl: true });
  await expect.element(readOnly).not.toBeInTheDocument();
  await emit(ready);
  await mint.click();
  await expect.element(screen.getByText(code)).toBeVisible();
  await emit({ ...ready, stopPending: true });
  await expect.element(screen.getByText(code)).not.toBeInTheDocument();
  await emit(ready);
  await expect.element(mint).toBeEnabled();
  await expect.element(screen.getByText(code)).not.toBeInTheDocument();
});

it("keeps Stop visible until host confirmation, without rendering action payloads", async () => {
  const readback = { screenshotBase64: "test-private-screenshot" };
  const activeGrant = {
    grantId: "grant-1",
    generation: 1,
    caller,
    target,
    accessLevel: "view",
    grantedAt: time,
    activeAction: "enterText",
    readback,
    typedText: "test-private-typed-text",
  } as const;
  const { bridge, emit } = mockDesktop(ready);
  const initialState = Promise.withResolvers<ComputerUseSnapshot>();
  const stoppedState = Promise.withResolvers<ComputerUseSnapshot>();
  bridge.computerUseGetState.mockReturnValue(initialState.promise);
  bridge.computerUseStop
    .mockReturnValueOnce(stoppedState.promise)
    .mockImplementationOnce(async () => {
      await emit(ready);
      return ready;
    });
  using _bridge = stubGlobal("desktopBridge", bridge);
  await using screen = await render(
    <>
      <ComputerUseCoordinator />
      <main>Chat</main>
    </>,
  );
  await emit({ ...ready, activeGrant });
  await act(() => initialState.resolve(ready));
  const bar = screen.getByRole("region", { name: "Computer Use session" });
  await expect.element(bar.getByText("Example Notes: Release notes")).toBeVisible();
  await expect.element(bar.getByText("View only")).toBeVisible();
  expect(screen.container.innerHTML).not.toMatch(/test-private-|data:image\//u);
  await screen.rerender(
    <>
      <ComputerUseCoordinator />
      <main>Settings</main>
    </>,
  );
  await bar.getByRole("button", { name: "Stop", exact: true }).click();
  expect(bridge.computerUseStop).toHaveBeenCalledOnce();
  await emit({ ...ready, stopPending: true });
  await expect.element(bar.getByRole("button", { name: "Stopping…" })).toBeDisabled();
  await act(() => stoppedState.reject(new Error("UNAVAILABLE_HOST")));
  const retry = bar.getByRole("button", { name: "Retry stop" });
  await expect.element(retry).toBeEnabled();
  await retry.click();
  expect(bridge.computerUseStop).toHaveBeenCalledTimes(2);
  await expect.element(bar).not.toBeInTheDocument();
});
