import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { NativeClerkAuthReconcileResult } from "../cloud/reconcileNativeClerkAuth";

const { Children, mocks } = vi.hoisted(() => {
  let authState = { isLoaded: true, isSignedIn: false };
  const listeners = new Set<() => void>();
  return {
    Children: ({ children }: { children?: ReactNode }) => children,
    mocks: {
      getAuth: () => authState,
      subscribeAuth: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setAuth: (next: { isLoaded: boolean; isSignedIn: boolean }) => {
        authState = next;
        for (const listener of Array.from(listeners)) listener();
      },
      goBack: vi.fn(),
      reconcileNativeClerkAuth: vi.fn<() => Promise<NativeClerkAuthReconcileResult>>(),
    },
  };
});

vi.mock("@clerk/expo", () => ({
  useAuth: () => useSyncExternalStore(mocks.subscribeAuth, mocks.getAuth),
}));
vi.mock("@clerk/expo/native-components", () => ({
  AuthView: () => <div data-testid="auth-view">AuthView</div>,
  UserProfileView: () => <div data-testid="user-profile-view">UserProfileView</div>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mocks.goBack }),
}));
vi.mock("react-native", () => ({
  View: Children,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: Children,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="activity-indicator">Loading</div>,
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title, onClose }: { title: string; onClose?: () => void }) => (
    <div>
      <span>{title}</span>
      <button onClick={onClose}>Close</button>
    </div>
  ),
}));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({
    title,
    detail,
    actionLabel,
    onAction,
  }: {
    title: string;
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
  }) => (
    <div data-testid="sync-failed-state">
      <h1>{title}</h1>
      <p>{detail}</p>
      {actionLabel && onAction ? <button onClick={onAction}>{actionLabel}</button> : null}
    </div>
  ),
}));
vi.mock("../cloud/publicConfig", () => ({
  hasCloudPublicConfig: () => true,
}));
vi.mock("../cloud/reconcileNativeClerkAuth", () => ({
  reconcileNativeClerkAuth: mocks.reconcileNativeClerkAuth,
}));
vi.mock("../cloud/T3ConnectProfilePage", () => ({
  T3ConnectProfilePage: () => null,
}));

import { SettingsAuthRouteScreen } from "./SettingsAuthRouteScreen";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.setAuth({ isLoaded: true, isSignedIn: false });
  mocks.goBack.mockReset();
  mocks.reconcileNativeClerkAuth.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("SettingsAuthRouteScreen", () => {
  it("shows a dismissible loading state while checking and mounts AuthView only after signed-out is confirmed", async () => {
    const firstCheck = Promise.withResolvers<NativeClerkAuthReconcileResult>();
    mocks.reconcileNativeClerkAuth
      .mockReturnValueOnce(firstCheck.promise)
      .mockResolvedValueOnce("signed-out");

    await act(async () => {
      root.render(<SettingsAuthRouteScreen />);
    });

    expect(container.querySelector('[data-testid="auth-view"]')).toBeNull();
    expect(container.querySelector('[data-testid="activity-indicator"]')).not.toBeNull();

    await act(async () => {
      firstCheck.resolve("sync-failed");
    });

    expect(container.querySelector('[data-testid="auth-view"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-failed-state"]')).not.toBeNull();
    expect(container.textContent).toContain("Couldn't sync your account");

    const retryButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Try Again",
    );
    expect(retryButton).not.toBeUndefined();

    await act(async () => {
      retryButton?.click();
    });

    expect(mocks.reconcileNativeClerkAuth).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="sync-failed-state"]')).toBeNull();
    expect(container.querySelector('[data-testid="auth-view"]')).not.toBeNull();
  });

  it("switches straight to UserProfileView without mounting AuthView when route recovery signs JS in", async () => {
    mocks.reconcileNativeClerkAuth.mockImplementation(async () => {
      mocks.setAuth({ isLoaded: true, isSignedIn: true });
      return "signed-in";
    });

    await act(async () => {
      root.render(<SettingsAuthRouteScreen />);
    });

    expect(container.querySelector('[data-testid="auth-view"]')).toBeNull();
    expect(container.querySelector('[data-testid="user-profile-view"]')).not.toBeNull();
  });
});
