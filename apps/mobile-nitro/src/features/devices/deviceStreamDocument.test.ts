import { deviceStreamBaseUrl } from "@t3tools/client-runtime/device/hub-access";
import { describe, expect, it } from "vite-plus/test";
import { deviceStreamDocument, deviceStreamMessage } from "./deviceStreamDocument.ts";

describe("deviceStreamDocument", () => {
  it("only gives HTTP iOS streams a secure Android origin when they require WebCodecs", () => {
    const lan = "http://10.0.0.2:3773/api/device-hub";
    expect(deviceStreamBaseUrl("ios", "ios", lan)).toBe("file:///");
    expect(deviceStreamBaseUrl("android", "android", lan)).toBe("https://localhost/");
    expect(deviceStreamBaseUrl("android", "ios", lan)).toBe("http://10.0.0.2:3773/");
    expect(deviceStreamBaseUrl("android", "ios", lan, true)).toBe("https://localhost/");
    expect(deviceStreamBaseUrl("android", "ios", "https://relay.test/api/device-hub", true)).toBe(
      "https://relay.test/",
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
});
