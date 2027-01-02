import type { DeviceSummary } from "@t3tools/contracts/device";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import { DeviceToolsPanel } from "./DeviceToolsPanel";
import type { DeviceControls } from "./useDeviceControls";
import "~/index.css";

const device: DeviceSummary = {
  hostId: "local",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS 19",
  booted: true,
  physical: false,
};

function makeControls(): {
  readonly controls: DeviceControls;
  readonly act: ReturnType<typeof vi.fn<DeviceControls["act"]>>;
} {
  const act = vi.fn<DeviceControls["act"]>(() => Promise.resolve(true));
  return {
    act,
    controls: {
      detail: {
        hostId: "local",
        deviceId: "phone",
        settings: {},
        foregroundApp: null,
        readAt: "2026-01-01T00:00:00.000Z",
      },
      pending: false,
      error: null,
      act,
      disabled: false,
      foregroundApp: null,
    },
  };
}

describe("DeviceToolsPanel location inputs", () => {
  it.each([
    ["۳۰٫۵", "۱۲۰٫۲۵", 30.5, 120.25],
    ["٣٠٫٥", "-١٢٠٫٢٥", 30.5, -120.25],
    ["30,5", "-120,25", 30.5, -120.25],
  ])(
    "accepts localized latitude %s and longitude %s",
    async (latitude, longitude, expectedLatitude, expectedLongitude) => {
      const { controls, act } = makeControls();
      await using screen = await render(
        <DeviceToolsPanel
          controls={controls}
          hostDiagnostics={undefined}
          device={device}
          access={null}
          axOverlay={false}
          onAxOverlayChange={() => undefined}
          onClose={() => undefined}
        />,
        { router: false },
      );

      await userEvent.fill(screen.getByPlaceholder("Latitude"), latitude);
      await userEvent.fill(screen.getByPlaceholder("Longitude"), longitude);

      const setButton = screen.getByRole("button", { name: "Set" });
      await expect.element(setButton).toBeEnabled();
      await setButton.click();
      expect(act).toHaveBeenCalledWith({
        type: "setLocation",
        latitude: expectedLatitude,
        longitude: expectedLongitude,
      });
    },
  );

  it.each([
    ["30,5,1", "10"],
    ["۳۰٫۵٫۱", "10"],
    ["۹۰٫۱", "10"],
    ["10", "۱۸۰٫۱"],
    ["   ", "10"],
  ])("keeps Set disabled for invalid latitude %s and longitude %s", async (latitude, longitude) => {
    const { controls } = makeControls();
    await using screen = await render(
      <DeviceToolsPanel
        controls={controls}
        hostDiagnostics={undefined}
        device={device}
        access={null}
        axOverlay={false}
        onAxOverlayChange={() => undefined}
        onClose={() => undefined}
      />,
      { router: false },
    );

    await userEvent.fill(screen.getByPlaceholder("Latitude"), latitude);
    await userEvent.fill(screen.getByPlaceholder("Longitude"), longitude);

    await expect.element(screen.getByRole("button", { name: "Set" })).toBeDisabled();
  });
});
