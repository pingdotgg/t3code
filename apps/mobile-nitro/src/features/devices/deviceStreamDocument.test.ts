import { describe, expect, it } from "vite-plus/test";
import { canShowBrowserPictureInPicture } from "../browser/browserPreviewPlatform.ts";
import {
  deviceStreamBaseUrl,
  deviceStreamDocument,
  deviceStreamMessage,
} from "./deviceStreamDocument.ts";

describe("deviceStreamDocument", () => {
  it("picks baseUrl by viewer and device platform", () => {
    expect(deviceStreamBaseUrl("ios", "ios", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "file:///",
    );
    expect(deviceStreamBaseUrl("android", "android", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "https://localhost/",
    );
    expect(deviceStreamBaseUrl("android", "ios", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "http://10.0.0.2:3773/",
    );
  });

  it("escapes script closings and parses valid bridge messages", () => {
    const html = deviceStreamDocument('{"a":"<script>"}', "console.log('</script>')");
    expect(html).not.toContain('<script>"');
    expect(html).not.toContain("'</script>'");

    expect(deviceStreamMessage(JSON.stringify({ type: "unauthorized" }))).toEqual({
      type: "unauthorized",
    });
    expect(deviceStreamMessage(JSON.stringify({ type: "input", connected: true }))).toEqual({
      type: "input",
      connected: true,
    });
    expect(deviceStreamMessage(JSON.stringify({ type: "status", status: "streaming" }))).toEqual({
      type: "status",
      status: "streaming",
      detail: undefined,
    });
    expect(deviceStreamMessage("not-json")).toBeNull();
  });

  it("shows browser picture-in-picture only on iOS when supported", () => {
    expect(
      canShowBrowserPictureInPicture("android", { supported: true, active: false }, null),
    ).toBe(false);
    expect(canShowBrowserPictureInPicture("android", { supported: true, active: true }, null)).toBe(
      false,
    );
    expect(canShowBrowserPictureInPicture("ios", { supported: true, active: false }, null)).toBe(
      true,
    );
    expect(
      canShowBrowserPictureInPicture(
        "ios",
        { supported: true, active: false },
        "http://10.0.0.2:3773/file.pdf",
      ),
    ).toBe(false);
    expect(
      canShowBrowserPictureInPicture(
        "ios",
        { supported: true, active: true },
        "http://10.0.0.2:3773/file.pdf",
      ),
    ).toBe(true);
    expect(canShowBrowserPictureInPicture("ios", { supported: false, active: false }, null)).toBe(
      false,
    );
  });
});
