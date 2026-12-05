import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { act, render } from "../../../test/render";
import { VoiceInputSetup } from "./VoiceInputSetup";

function wizard(open: boolean) {
  return (
    <VoiceInputSetup
      open={open}
      step={1}
      environmentId={null}
      status={null}
      model={null}
      language={null}
      downloading={false}
      error={null}
      onOpenChange={() => {}}
      onRetryCatalog={null}
      onDownload={() => {}}
      onCancelDownload={() => {}}
      onStartRecording={() => {}}
    />
  );
}

it.each([
  { latest: "succeeds", showsError: false },
  { latest: "fails", showsError: true },
] as const)(
  "ignores a superseded microphone refresh when the latest one $latest",
  async ({ latest, showsError }) => {
    await using screen = await render(wizard(false));
    const old = Promise.withResolvers<MediaDeviceInfo[]>();
    const current = Promise.withResolvers<MediaDeviceInfo[]>();
    const mediaDevices = navigator.mediaDevices;
    using _enumeration = vi
      .spyOn(mediaDevices, "enumerateDevices")
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);

    await screen.rerender(wizard(true));
    const picker = page.getByRole("combobox", { name: "Microphone", exact: true });
    const alert = page.getByRole("alert").filter({ hasText: "Couldn’t list microphones" });
    await expect.element(picker).toBeDisabled();

    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
      if (latest === "fails") current.reject(new Error("Enumeration failed"));
      else current.resolve([]);
    });
    await expect.element(picker).toBeEnabled();

    await act(async () => {
      if (latest === "succeeds") old.reject(new Error("Superseded enumeration failed"));
      else old.resolve([]);
    });
    expect(alert.query() !== null).toBe(showsError);
  },
);

it.each([
  {
    name: "a saved microphone",
    settings: {
      voiceMicrophone: "",
      voiceMicrophones: [
        { kind: "device" as const, deviceId: "usb-mic-1", label: "USB Mic" },
        { kind: "default" as const },
      ],
    },
    pendingLabel: "USB Mic",
  },
  {
    name: "a legacy unlabelled microphone",
    settings: {
      voiceMicrophone: "usb-mic-1",
      voiceMicrophones: [],
    },
    pendingLabel: "Saved microphone",
  },
] as const)(
  "keeps $name selectable before device ids are known",
  async ({ settings, pendingLabel }) => {
    const previous = getClientSettings();
    using cleanup = new DisposableStack();
    cleanup.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...previous, ...settings });

    const pending = Promise.withResolvers<MediaDeviceInfo[]>();
    const mediaDevices = navigator.mediaDevices;
    using enumeration = vi
      .spyOn(mediaDevices, "enumerateDevices")
      .mockReturnValueOnce(pending.promise);

    await using _screen = await render(wizard(true));
    const picker = page.getByRole("combobox", { name: "Microphone", exact: true });
    const unplugged = page.getByText("That microphone is unplugged. Pick another one.");

    await expect.element(picker).toBeDisabled();
    await expect.element(picker).toHaveTextContent(pendingLabel);
    await expect.element(unplugged).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve([
        { deviceId: "", label: "", groupId: "", kind: "audioinput" } as MediaDeviceInfo,
      ]);
    });
    await expect.element(picker).toBeEnabled();
    await expect.element(picker).toHaveTextContent(pendingLabel);
    await expect.element(unplugged).not.toBeInTheDocument();

    await picker.click();
    const savedOption = page.getByRole("option", { name: pendingLabel, exact: true });
    await expect.element(savedOption).toBeVisible();
    await expect.element(savedOption).toHaveAttribute("aria-selected", "true");
    await savedOption.click();
    await expect.element(savedOption).not.toBeInTheDocument();
    await expect.element(picker).toHaveTextContent(pendingLabel);

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "usb-mic-1",
        label: "USB Mic (Live)",
        groupId: "usb",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toHaveTextContent("USB Mic (Live)");
    await expect.element(unplugged).not.toBeInTheDocument();

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "built-in",
        label: "Built-in Mic",
        groupId: "built-in",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toHaveTextContent("System default");
    await expect.element(unplugged).not.toBeInTheDocument();
  },
);
