import { describe, expect, it } from "vite-plus/test";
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
    expect(deviceStreamMessage(JSON.stringify({ type: "renewAccess" }))).toEqual({
      type: "renewAccess",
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
});
