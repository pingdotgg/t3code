import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  sanitizeWorkspaceImage,
  WORKSPACE_IMAGE_MAX_BYTES,
  WorkspaceIcon,
} from "./workspaceIcon.ts";

const svg = (xml: string) => `data:image/svg+xml;base64,${btoa(xml)}`;

describe("workspace images", () => {
  it("accepts the three project icon formats", () => {
    const valid = Schema.is(WorkspaceIcon);
    expect(valid({ kind: "monogram", text: "AB", color: "blue" })).toBe(true);
    expect(valid({ kind: "emoji", emoji: "🌿" })).toBe(true);
    expect(valid({ kind: "lucide", name: "leaf", color: "green" })).toBe(true);
  });

  it("strips active SVG content, external references, and handlers", () => {
    const source = svg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="bad()"><script>bad()</script><foreignObject><iframe /></foreignObject><object/><embed/><g id="safe"><path d="M0 0" fill="url(https://evil.invalid/a)" stroke="rgb(59, 130, 246)"/></g><use href="#safe"/><use xlink:href="javascript:bad()"/><use href="https://evil.invalid/file"/></svg>',
    );
    const sanitized = sanitizeWorkspaceImage(source);
    expect(sanitized).not.toBeNull();
    const xml = atob(sanitized!.split(",")[1]!);
    expect(xml).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><g id="safe"><path d="M0 0" stroke="rgb(59, 130, 246)"></path></g><use href="#safe"></use><use></use><use></use></svg>',
    );
    expect(sanitizeWorkspaceImage(sanitized!)).toBe(sanitized);
  });

  it("rejects invalid image types, malformed SVG, DTDs, and oversize payloads", () => {
    expect(sanitizeWorkspaceImage("data:image/gif;base64,R0lGODlh")).toBeNull();
    expect(sanitizeWorkspaceImage("data:image/png;base64,PHN2Zz4=")).toBeNull();
    expect(sanitizeWorkspaceImage(svg("<svg><rect></svg>"))).toBeNull();
    expect(sanitizeWorkspaceImage(svg("<!DOCTYPE svg><svg/>"))).toBeNull();
    const header = "\x89PNG\r\n\x1a\n";
    const png = (size: number) => `data:image/png;base64,${btoa(header.padEnd(size, "\0"))}`;
    expect(sanitizeWorkspaceImage(png(WORKSPACE_IMAGE_MAX_BYTES))).not.toBeNull();
    expect(sanitizeWorkspaceImage(png(WORKSPACE_IMAGE_MAX_BYTES + 1))).toBeNull();
  });
});
