import { describe, expect, it } from "vite-plus/test";

import { externalLinkLabel } from "./externalLinkLabel.ts";

const PAGE_ID = "0123456789abcdef0123456789abcdef";

describe("externalLinkLabel", () => {
  it.each([
    ["https://github.com/pingdotgg/t3code/pull/32645", "pingdotgg/t3code#32645"],
    ["https://github.com/pingdotgg/t3code/issues/5843/", "pingdotgg/t3code#5843"],
    ["https://github.com/pingdotgg/t3code/commit/5d4d629267a1b2c3", "pingdotgg/t3code@5d4d629"],
    ["https://linear.app/acme/issue/eng-42/fix-the-login-page", "ENG-42"],
    ["https://acme.slack.com/archives/C0123ABCD/p1700000000123456?thread_ts=1.2", "Slack · acme"],
    [`https://www.notion.so/acme/Launch-plan-Q3-${PAGE_ID}?pvs=4`, "Launch plan Q3"],
    [`https://acme.notion.site/${PAGE_ID}`, "Notion"],
    ["https://www.figma.com/design/AbC123/Checkout-flow%20v1.2?node-id=1-2", "Checkout flow v1.2"],
    ["https://docs.google.com/spreadsheets/u/1/d/1aB/edit?gid=0#gid=0", "Google Sheets"],
    ["https://docs.google.com/document/d/1aB/edit?usp=sharing&tab=t.0", "Google Docs"],
  ])("labels %s as %s", (href, label) => {
    expect(externalLinkLabel(href)?.label).toBe(label);
  });

  it.each([
    ["a pull request comment", "https://github.com/pingdotgg/t3code/pull/1#discussion_r2"],
    ["a pull request's files", "https://github.com/pingdotgg/t3code/pull/1/files"],
    ["a file", "https://github.com/pingdotgg/t3code/blob/main/README.md"],
    ["a page that only looks like a repository", "https://github.com/login/device"],
    ["one sheet", "https://docs.google.com/spreadsheets/d/1aB/edit?gid=12#gid=12"],
    ["one document tab", "https://docs.google.com/document/d/1aB/edit?tab=t.x1#heading=h.a"],
    ["a comment in a document", "https://docs.google.com/document/d/1aB/edit?disco=AAAA"],
    ["one Notion block", `https://www.notion.so/acme/Plan-${PAGE_ID}#0123`],
    ["one Figma comment", "https://www.figma.com/design/AbC123/Flow?node-id=1-2#456"],
    ["an unknown site", "https://example.com/a/b"],
    ["a lookalike host", "https://github.com.evil.example/a/b/pull/1"],
    ["a host hidden behind user info", "https://github.com@evil.example/a/b/pull/1"],
    ["user info on a known host", "https://evil.example@github.com/a/b/pull/1"],
    ["a title with a text-direction override", "https://www.figma.com/file/a/x%E2%80%AEgnp"],
    [
      "a title that reads as another address",
      "https://www.figma.com/file/a/https%3A%2F%2Fa.example",
    ],
    ["a title that names another site", "https://www.figma.com/file/a/github.com-login"],
    ["a site name in fullwidth characters", "https://www.figma.com/file/a/github%EF%BC%8Ecom"],
    ["an invisible title", "https://www.figma.com/file/a/%E3%85%A4"],
    ["a malformed title", "https://www.figma.com/file/a/%E0%A4%A"],
    ["a path named like an object's own members", "https://docs.google.com/constructor/d/x"],
    ["plain text", "github.com/pingdotgg/t3code"],
  ])("keeps %s as written", (_name, href) => {
    expect(externalLinkLabel(href)).toBeNull();
  });

  it("names the service in words only where the label does not", () => {
    const named = (href: string) => externalLinkLabel(href)?.namedLabel;
    expect(named(`https://acme.notion.site/Plan-${PAGE_ID}`)).toBe("Notion · Plan");
    expect(named(`https://acme.notion.site/${PAGE_ID}`)).toBe("Notion");
    expect(named("https://acme.slack.com/archives/C0123ABCD")).toBe("Slack · acme");
    expect(named("https://github.com/pingdotgg/t3code/pull/1")).toBe("pingdotgg/t3code#1");
  });

  it("never asks for an icon by workspace name", () => {
    expect(externalLinkLabel("https://acme.slack.com/archives/C0123ABCD")?.iconHost).toBe(
      "slack.com",
    );
    expect(externalLinkLabel(`https://acme.notion.site/Plan-${PAGE_ID}`)?.iconHost).toBe(
      "www.notion.so",
    );
  });
});
