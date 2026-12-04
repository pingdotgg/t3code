import type { MenuAction } from "@react-native-menu/menu";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  menuProps: null as {
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    actions: MenuAction[];
    onPressAction?: (event: { nativeEvent: { event: string } }) => void;
  } | null,
  pressableProps: null as {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { disabled?: boolean };
    disabled?: boolean;
    onPress?: () => void;
  } | null,
}));

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    ...props
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { disabled?: boolean };
    disabled?: boolean;
    onPress?: () => void;
  }) => {
    harness.pressableProps = props;
    return <button type="button">{children}</button>;
  },
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1 }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    ...props
  }: {
    children?: ReactNode;
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    actions: MenuAction[];
    onPressAction?: (event: { nativeEvent: { event: string } }) => void;
  }) => {
    harness.menuProps = props;
    return <div>{children}</div>;
  },
}));

import { ComposerAttachmentButton } from "./ComposerAttachmentButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  harness.menuProps = null;
  harness.pressableProps = null;
  document.body.innerHTML = "";
});

function renderButton(props: Parameters<typeof ComposerAttachmentButton>[0]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<ComposerAttachmentButton {...props} />);
  });
  return () => {
    act(() => {
      root.unmount();
    });
  };
}

describe("ComposerAttachmentButton", () => {
  it("renders Photo Library, Take Photo, and Choose Files in order when files are supported", () => {
    const onPickMedia = vi.fn(async () => undefined);
    const onTakePhoto = vi.fn(async () => undefined);
    const onPickFiles = vi.fn(async () => undefined);
    const unmount = renderButton({
      supportsFiles: true,
      onPickMedia,
      onTakePhoto,
      onPickFiles,
    });

    expect(harness.menuProps).toMatchObject({
      accessible: true,
      accessibilityLabel: "Add attachment",
      accessibilityRole: "button",
    });
    expect(harness.menuProps?.actions).toEqual([
      { id: "photos", title: "Photo Library", image: "photo" },
      { id: "camera", title: "Take Photo", image: "camera" },
      { id: "files", title: "Choose Files", image: "folder" },
    ]);
    expect(harness.pressableProps?.onPress).toBeUndefined();

    harness.menuProps?.onPressAction?.({ nativeEvent: { event: "photos" } });
    harness.menuProps?.onPressAction?.({ nativeEvent: { event: "camera" } });
    harness.menuProps?.onPressAction?.({ nativeEvent: { event: "files" } });

    expect(onPickMedia).toHaveBeenCalledOnce();
    expect(onTakePhoto).toHaveBeenCalledOnce();
    expect(onPickFiles).toHaveBeenCalledOnce();
    unmount();
  });

  it("still renders the Photo Library and Take Photo menu when files are unsupported", () => {
    const onPickMedia = vi.fn(async () => undefined);
    const onTakePhoto = vi.fn(async () => undefined);
    const onPickFiles = vi.fn(async () => undefined);
    const unmount = renderButton({
      supportsFiles: false,
      onPickMedia,
      onTakePhoto,
      onPickFiles,
    });

    expect(harness.menuProps).toMatchObject({
      accessible: true,
      accessibilityLabel: "Add attachment",
      accessibilityRole: "button",
    });
    expect(harness.menuProps?.actions).toEqual([
      { id: "photos", title: "Photo Library", image: "photo" },
      { id: "camera", title: "Take Photo", image: "camera" },
    ]);
    expect(harness.pressableProps?.onPress).toBeUndefined();

    harness.menuProps?.onPressAction?.({ nativeEvent: { event: "camera" } });
    expect(onTakePhoto).toHaveBeenCalledOnce();
    expect(onPickMedia).not.toHaveBeenCalled();
    expect(onPickFiles).not.toHaveBeenCalled();
    unmount();
  });

  it("renders a disabled button without Menu when disabled", () => {
    const unmount = renderButton({
      disabled: true,
      supportsFiles: true,
      onPickMedia: vi.fn(async () => undefined),
      onTakePhoto: vi.fn(async () => undefined),
      onPickFiles: vi.fn(async () => undefined),
    });

    expect(harness.menuProps).toBeNull();
    expect(harness.pressableProps).toMatchObject({
      accessibilityLabel: "Add attachment",
      accessibilityRole: "button",
      accessibilityState: { disabled: true },
      disabled: true,
    });
    unmount();
  });
});
