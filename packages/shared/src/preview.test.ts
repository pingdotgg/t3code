import { describe, expect, it } from "vite-plus/test";

import {
  normalizePreviewUrl,
  PreviewUrlNormalizationError,
  resolveAddressBarInput,
  previewPdfAssetUrl,
  resolveSearchUrlTemplate,
} from "./preview.ts";

describe("previewPdfAssetUrl", () => {
  it.each([
    "http://localhost:6497",
    "https://host.tailnet.test",
    "https://environment.tunnel.test",
  ])("loads PDF bytes through the client's connection at %s", (base) => {
    expect(
      previewPdfAssetUrl(
        "http://127.0.0.1:14537/api/assets/signed-token/Study%20guide.PDF?revision=2#page=8",
        base,
      ),
    ).toBe(`${base}/api/assets/signed-token/Study%20guide.PDF?revision=2#page=8`);
  });

  it.each([
    "http://localhost:6497/api/assets/token/index.html",
    "https://example.com/paper.pdf",
    "file:///api/assets/token/paper.pdf",
    "invalid",
  ])("leaves non-asset documents on their browser session: %s", (url) => {
    expect(previewPdfAssetUrl(url, "https://environment.test")).toBeNull();
  });

  it.each(["another-environment.test", "127.0.0.2.example.com", "128.0.0.1"])(
    "leaves a matching PDF path on unrelated host %s on its browser session",
    (host) => {
      const source = `https://${host}/api/assets/token/guide.pdf?revision=2#page=3`;
      expect(previewPdfAssetUrl(source, "https://environment.test")).toBeNull();
    },
  );

  it("keeps URLs from the connected environment", () => {
    const source = "https://environment.test/api/assets/token/guide.pdf#page=2";
    expect(previewPdfAssetUrl(source, "https://environment.test")).toBe(source);
  });

  it.each(["127.0.0.2", "localhost.", "[::1]"])(
    "remaps local assets on %s through the client connection",
    (host) => {
      expect(
        previewPdfAssetUrl(
          `http://${host}:14537/api/assets/token/guide.pdf?revision=2#page=3`,
          "https://remote.test",
        ),
      ).toBe("https://remote.test/api/assets/token/guide.pdf?revision=2#page=3");
    },
  );
});

describe("resolveAddressBarInput", () => {
  it.each([
    ["localhost:3000/?next=https://example.com", "http://localhost:3000/?next=https://example.com"],
    ["127.0.0.1:3000/#https://example.com", "http://127.0.0.1:3000/#https://example.com"],
    ["example.com/https://example.org", "https://example.com/https://example.org"],
  ])("opens the outer address when it contains another URL: %s", (input, expected) => {
    expect(resolveAddressBarInput(input)).toBe(expected);
  });

  it("opens what users type as addresses", () => {
    expect(resolveAddressBarInput("//127.0.0.1:44605/health")).toBe(
      "http://127.0.0.1:44605/health",
    );
    expect(resolveAddressBarInput("//example.com/docs")).toBe("https://example.com/docs");
    expect(resolveAddressBarInput("localhost:5173")).toBe("http://localhost:5173/");
    expect(resolveAddressBarInput("127.0.0.1:3000/path")).toBe("http://127.0.0.1:3000/path");
    expect(resolveAddressBarInput("my-box.tailnet.ts.net")).toBe("https://my-box.tailnet.ts.net/");
    expect(resolveAddressBarInput("cnn.com")).toBe("https://cnn.com/");
    expect(resolveAddressBarInput("devbox:8080")).toBe("https://devbox:8080/");
    expect(resolveAddressBarInput(" https://example.com/a b ")).toBe("https://example.com/a%20b");
    expect(resolveAddressBarInput("localhost:3000?q=a b")).toBe("http://localhost:3000/?q=a%20b");
    expect(resolveAddressBarInput("127.0.0.1:3000#a b")).toBe("http://127.0.0.1:3000/#a%20b");
    expect(resolveAddressBarInput("example.com:8080")).toBe("https://example.com:8080/");
    expect(resolveAddressBarInput("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(resolveAddressBarInput("app.localhost:5173")).toBe("http://app.localhost:5173/");
    expect(resolveAddressBarInput("app.localhost:5173/hello world")).toBe(
      "http://app.localhost:5173/hello%20world",
    );
    expect(resolveAddressBarInput("api.dev.localhost:3000#my section")).toBe(
      "http://api.dev.localhost:3000/#my%20section",
    );
    expect(resolveAddressBarInput("app.localhost/hello world")).toBe(
      "http://app.localhost/hello%20world",
    );
    expect(resolveAddressBarInput("localhost?q=a b")).toBe("http://localhost/?q=a%20b");
    expect(resolveAddressBarInput("localhost./health")).toBe("http://localhost./health");
    expect(resolveAddressBarInput("localhost.?debug=1")).toBe("http://localhost./?debug=1");
    expect(resolveAddressBarInput("192.168.1.5:3000")).toBe("https://192.168.1.5:3000/");
    expect(resolveAddressBarInput("intranet\\report.pdf")).toBe("https://intranet/report.pdf");
  });

  it("opens addresses with credentials directly", () => {
    expect(resolveAddressBarInput("https://alice@example.com")).toBe("https://alice@example.com/");
    expect(resolveAddressBarInput("//alice@example.com")).toBe("https://alice@example.com/");
    expect(resolveAddressBarInput("alice@example.com:8080")).toBe(
      "https://alice@example.com:8080/",
    );
    expect(resolveAddressBarInput("alice@example.com/docs")).toBe("https://alice@example.com/docs");
    expect(resolveAddressBarInput("alice@example.com\\docs")).toBe(
      "https://alice@example.com/docs",
    );
    expect(resolveAddressBarInput("alice@intranet\\report.pdf")).toBe(
      "https://alice@intranet/report.pdf",
    );
    expect(resolveAddressBarInput("alice@localhost")).toBe("http://alice@localhost/");
    expect(resolveAddressBarInput("alice@app.localhost")).toBe("http://alice@app.localhost/");
    expect(resolveAddressBarInput("alice@dev_box.localhost")).toBe(
      "http://alice@dev_box.localhost/",
    );
    expect(resolveAddressBarInput("alice@café.localhost")).toBe(
      "http://alice@xn--caf-dma.localhost/",
    );
    expect(resolveAddressBarInput("alice@127.1")).toBe("http://alice@127.0.0.1/");
    expect(resolveAddressBarInput("alice@192.168.1.5")).toBe("https://alice@192.168.1.5/");
  });

  it.each(["alice@example.com", "first.last+tag@mail.example.co.uk", "alice@127.1.example.com"])(
    "searches for a bare email address: %s",
    (input) => {
      expect(resolveAddressBarInput(input)).toBe(
        `https://duckduckgo.com/?q=${encodeURIComponent(input)}`,
      );
    },
  );

  it.each([
    ["127.0.0.1:44605/my file?probe=1", "http://127.0.0.1:44605/my%20file?probe=1"],
    ["//127.0.0.1:44605/my file", "http://127.0.0.1:44605/my%20file"],
    ["localhost:3000/a b", "http://localhost:3000/a%20b"],
    ["[::1]:3000/docs/read me.html", "http://[::1]:3000/docs/read%20me.html"],
    ["192.168.1.5:3000/search?q=a b", "https://192.168.1.5:3000/search?q=a%20b"],
  ])("opens a local address whose path has spaces: %s", (input, expected) => {
    expect(resolveAddressBarInput(input)).toBe(expected);
  });

  it.each([
    "10.0.0.0/8 vs 172.16.0.0/12",
    "127.0.0.0/8 loopback range",
    "1.1.1.1/ dns",
    "localhost:3000 is not responding",
    "-a.localhost:3000/hello world",
    "16:9/4:3 ratio",
    "16:9/4:3 aspect ratio",
    "user@localhost:3000/a b",
    "localhost:3000\\a b",
    "//div/span text",
    "http: status codes",
    "https: certificate error",
  ])("searches for text with spaces that only resembles an address: %s", (input) => {
    expect(resolveAddressBarInput(input)).toBe(
      `https://duckduckgo.com/?q=${encodeURIComponent(input)}`,
    );
  });

  it("searches for text that is not an address", () => {
    expect(resolveAddressBarInput("weather")).toBe("https://duckduckgo.com/?q=weather");
    expect(resolveAddressBarInput("//eslint-disable-next-line")).toBe(
      "https://duckduckgo.com/?q=%2F%2Feslint-disable-next-line",
    );
    expect(resolveAddressBarInput("how to center a div")).toBe(
      "https://duckduckgo.com/?q=how%20to%20center%20a%20div",
    );
    expect(resolveAddressBarInput("what is cnn.com")).toBe(
      "https://duckduckgo.com/?q=what%20is%20cnn.com",
    );
    expect(resolveAddressBarInput("what is https://example.com")).toBe(
      "https://duckduckgo.com/?q=what%20is%20https%3A%2F%2Fexample.com",
    );
    expect(resolveAddressBarInput("what is 10:30")).toBe(
      "https://duckduckgo.com/?q=what%20is%2010%3A30",
    );
    expect(resolveAddressBarInput("std::vector")).toBe("https://duckduckgo.com/?q=std%3A%3Avector");
    expect(() => resolveAddressBarInput("mailto:alice@example.com")).toThrow(
      expect.objectContaining({ reason: "unsupported-protocol", protocol: "mailto:" }),
    );
    expect(resolveAddressBarInput("note: buy milk")).toBe(
      "https://duckduckgo.com/?q=note%3A%20buy%20milk",
    );
  });

  it("still rejects empty input and unsupported schemes", () => {
    expect(() => resolveAddressBarInput("  ")).toThrow(PreviewUrlNormalizationError);
    expect(() => resolveAddressBarInput("ftp://example.com")).toThrow(PreviewUrlNormalizationError);
    expect(() => resolveAddressBarInput("mailto:alice@example.com")).toThrow(
      PreviewUrlNormalizationError,
    );
    expect(() => resolveAddressBarInput("data:text/plain,hello")).toThrow(
      PreviewUrlNormalizationError,
    );
    for (const input of ["ftp:21", "tel:5551234"]) {
      expect(() => resolveAddressBarInput(input)).toThrow(PreviewUrlNormalizationError);
    }
    expect(resolveAddressBarInput("devbox:8080")).toBe("https://devbox:8080/");
  });

  it("searches with the given template and still opens addresses directly", () => {
    const google = resolveSearchUrlTemplate({
      browserSearchEngine: "google",
      browserCustomSearchUrl: "",
    });
    expect(resolveAddressBarInput("how to center a div", google)).toBe(
      "https://www.google.com/search?q=how%20to%20center%20a%20div",
    );
    expect(resolveAddressBarInput("cnn.com", google)).toBe("https://cnn.com/");
    expect(resolveAddressBarInput("a&b", "https://search.example/?q=%s&lang=en")).toBe(
      "https://search.example/?q=a%26b&lang=en",
    );
  });
});

describe("resolveSearchUrlTemplate", () => {
  it("uses a valid custom template and falls back to DuckDuckGo for an unusable one", () => {
    expect(
      resolveSearchUrlTemplate({
        browserSearchEngine: "custom",
        browserCustomSearchUrl: " https://search.example/?q=%s ",
      }),
    ).toBe("https://search.example/?q=%s");
    for (const browserCustomSearchUrl of [
      "https://search.example/?q=",
      "javascript:alert('%s')",
      "https://%s.example.com/",
      "https://%s@search.example/?q=%s",
    ]) {
      expect(
        resolveSearchUrlTemplate({ browserSearchEngine: "custom", browserCustomSearchUrl }),
      ).toBe("https://duckduckgo.com/?q=%s");
    }
  });
});

describe("normalizePreviewUrl", () => {
  it.each([
    ["127.0.0.2:3000/path", "http://127.0.0.2:3000/path"],
    ["127.255.255.254:443/path", "http://127.255.255.254:443/path"],
    ["0x7f.0.0.2:3000", "http://127.0.0.2:3000/"],
    ["127.0.0.2.example.com:3000", "https://127.0.0.2.example.com:3000/"],
    ["https://127.0.0.2:80/path", "https://127.0.0.2:80/path"],
    ["app.localhost:5173", "http://app.localhost:5173/"],
    ["https://app.localhost:5173", "https://app.localhost:5173/"],
    ["localhost.example.com:3000", "https://localhost.example.com:3000/"],
  ])("infers the scheme for loopback-looking %s", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ["0.0.0.0.:44605/health", "http://0.0.0.0:44605/health"],
    ["0.0.0.0?debug=1", "http://0.0.0.0/?debug=1"],
    ["[::]#health", "http://[::]/#health"],
    ["[::0]:443/health", "http://[::]:443/health"],
  ])("infers http for wildcard address %s", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ["http:/127.0.0.1:44605/health?probe=1", "http://127.0.0.1:44605/health?probe=1"],
    ["https:/example.com/path", "https://example.com/path"],
  ])("keeps the host of single-slash %s", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
  });

  it.each([
    ["http:127.0.0.1:44605/health", "http://127.0.0.1:44605/health"],
    ["https:example.com/path", "https://example.com/path"],
  ])("keeps the host of slashless %s", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
    expect(resolveAddressBarInput(input)).toBe(expected);
  });

  it.each([
    ["http:8080", "https://http:8080/"],
    ["https:8443/health", "https://https:8443/health"],
  ])("preserves the bare host and port in %s", (input, expected) => {
    expect(normalizePreviewUrl(input)).toBe(expected);
    expect(resolveAddressBarInput(input)).toBe(expected);
  });

  it("tells agents how to open a blank tab and which URLs are accepted", () => {
    expect(() => normalizePreviewUrl("about:blank")).toThrow(
      /preview_open, omit url when creating a new tab[^.]*blank tab/i,
    );
    expect(() => normalizePreviewUrl("about:blank")).toThrow(/http\(s\)/i);
    expect(() => normalizePreviewUrl("about:blank")).toThrow(/schemeless host/i);
  });

  it("rejects unparseable input without retaining credentials or tokens", () => {
    const rawUrl = "https://user:password@example.com:bad/path?access_token=secret#fragment";
    try {
      normalizePreviewUrl(rawUrl);
      expect.unreachable("expected URL normalization to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewUrlNormalizationError);
      expect(error).toMatchObject({
        inputLength: rawUrl.length,
        reason: "parse",
        protocol: "https:",
      });
      expect(error).not.toHaveProperty("rawUrl");
      expect((error as PreviewUrlNormalizationError).cause).toBeInstanceOf(Error);
      expect((error as PreviewUrlNormalizationError).message).not.toContain(
        ((error as PreviewUrlNormalizationError).cause as Error).message,
      );
      expect((error as PreviewUrlNormalizationError).message).not.toMatch(
        /user|password|access_token|secret|fragment/,
      );
    }
  });

  it("reports explicit non-web schemes instead of reading them as a host", () => {
    for (const [rawUrl, protocol] of [
      ["about:blank", "about:"],
      ["mailto:alice@example.com", "mailto:"],
      ["javascript:alert(1)", "javascript:"],
    ] as const) {
      expect(() => normalizePreviewUrl(rawUrl)).toThrow(
        expect.objectContaining({ reason: "unsupported-protocol", protocol }),
      );
    }
    expect(normalizePreviewUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizePreviewUrl("devbox:8080")).toBe("https://devbox:8080/");
  });
});
