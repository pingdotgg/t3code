import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const mockHomeByEnv = vi.hoisted(
  () =>
    new Map<string, { readonly homeDirectory: string | null; readonly os: "linux" | "windows" }>([
      ["env-taskboard-md", { homeDirectory: "/home/dev", os: "linux" }],
      ["env-taskboard-md-win", { homeDirectory: "C:\\Users\\dev", os: "windows" }],
      ["env-taskboard-md-hash", { homeDirectory: "/home/dev#ops", os: "linux" }],
      ["env-taskboard-md-no-home", { homeDirectory: null, os: "linux" }],
    ]),
);

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: EnvironmentId) =>
        Atom.make(() => {
          const entry = mockHomeByEnv.get(environmentId);
          return entry === undefined || entry.homeDirectory === null
            ? undefined
            : {
                homeDirectory: entry.homeDirectory,
                availableEditors: [],
                environment: {
                  capabilities: { issues: false },
                  platform: { os: entry.os },
                },
              };
        })) as unknown as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});

import { TaskboardMarkdown } from "./taskboardMarkdown";

const threadRef = {
  environmentId: EnvironmentId.make("env-taskboard-md"),
  threadId: ThreadId.make("thread-taskboard-md"),
};

const windowsThreadRef = {
  environmentId: EnvironmentId.make("env-taskboard-md-win"),
  threadId: ThreadId.make("thread-taskboard-md-win"),
};

const hashHomeThreadRef = {
  environmentId: EnvironmentId.make("env-taskboard-md-hash"),
  threadId: ThreadId.make("thread-taskboard-md-hash"),
};

const noHomeThreadRef = {
  environmentId: EnvironmentId.make("env-taskboard-md-no-home"),
  threadId: ThreadId.make("thread-taskboard-md-no-home"),
};

describe("TaskboardMarkdown", () => {
  it("renders home-relative and absolute paths as file chips, external URLs as links, and plain relative paths as inert text", async () => {
    const markdown = [
      "See [notes](~/notes.md), [~/self.md](~/self.md), `~/inline.ts`, and `/var/log/app.log`.",
      "Ignore [readme](README.md), [scheme-rel](https:guide), [file-rel](file:README.md), [bad](javascript:alert(1)), and ![local](diagram.png).",
      "Open [docs](https://example.com/docs) and [mail](mailto:dev@example.com).",
    ].join("\n\n");

    await using screen = await render(<TaskboardMarkdown text={markdown} threadRef={threadRef} />);

    // Home-relative labeled link expands against homeDirectory into a host file chip with its label sibling.
    const notesChip = screen.container.querySelector<HTMLAnchorElement>(
      'a.chat-markdown-file-link[href="/home/dev/notes.md"]',
    );
    expect(notesChip).not.toBeNull();
    const notesWrapper = notesChip?.parentElement?.closest("[data-markdown-copy]");
    expect(notesWrapper?.querySelector(".whitespace-normal")?.textContent?.trim()).toBe("notes");

    // Self-labeled home-relative link renders only the file chip inside its outer copy wrapper.
    const selfChip = screen.container.querySelector<HTMLAnchorElement>(
      'a.chat-markdown-file-link[href="/home/dev/self.md"]',
    );
    expect(selfChip).not.toBeNull();
    const selfWrapper = selfChip?.parentElement?.closest("[data-markdown-copy]");
    expect(selfWrapper).not.toBeNull();
    expect(selfWrapper?.querySelector(".whitespace-normal")).toBeNull();

    // Inline code ~/inline.ts and absolute path become file chips.
    expect(
      screen.container.querySelector('a.chat-markdown-file-link[href="/home/dev/inline.ts"]'),
    ).not.toBeNull();
    expect(
      screen.container.querySelector('a.chat-markdown-file-link[href="/var/log/app.log"]'),
    ).not.toBeNull();

    // Plain relative links, relative scheme prefixes, and unsafe protocols render as inert text, never anchors.
    expect(screen.container.textContent).toContain("readme");
    expect(screen.container.textContent).toContain("scheme-rel");
    expect(screen.container.textContent).toContain("file-rel");
    expect(screen.container.textContent).toContain("bad");
    expect(screen.container.querySelector('a[href="README.md"]')).toBeNull();
    expect(screen.container.querySelector('a[href="/README.md"]')).toBeNull();
    expect(screen.container.querySelector('a[href="https:guide"]')).toBeNull();
    expect(screen.container.querySelector('a[href^="javascript:"]')).toBeNull();
    const allAnchors = Array.from(screen.container.querySelectorAll("a"));
    expect(allAnchors.some((anchor) => anchor.textContent?.includes("readme"))).toBe(false);
    expect(allAnchors.some((anchor) => anchor.textContent?.includes("scheme-rel"))).toBe(false);
    expect(allAnchors.some((anchor) => anchor.textContent?.includes("file-rel"))).toBe(false);
    expect(allAnchors.some((anchor) => anchor.textContent?.includes("bad"))).toBe(false);

    // Local relative images render alt text instead of broken <img> elements.
    expect(screen.container.querySelector("img")).toBeNull();
    expect(screen.container.textContent).toContain("local");

    // Explicit external HTTPS and mailto links stay external target="_blank" anchors.
    const docsLink = screen.container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/docs"]',
    );
    expect(docsLink).not.toBeNull();
    expect(docsLink?.target).toBe("_blank");
    expect(docsLink?.rel).toContain("noopener");
    expect(
      screen.container.querySelector<HTMLAnchorElement>('a[href="mailto:dev@example.com"]'),
    ).not.toBeNull();
  });

  it("expands Windows home-relative backslash and slash links without doubling separators or corrupting ampersands", async () => {
    const markdown = [
      String.raw`See [notes](~\notes.md), [amp](~\dir\a&b.md), [slash](~/sub/file.md), [~\self.md](~\self.md), and ` +
        "`~\\inline.ts`.",
    ].join("\n\n");

    await using screen = await render(
      <TaskboardMarkdown text={markdown} threadRef={windowsThreadRef} />,
    );

    const chips = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a.chat-markdown-file-link"),
    );
    const hrefs = chips.map((chip) => chip.getAttribute("href"));

    expect(hrefs).toContain("C:/Users/dev/notes.md");
    expect(hrefs).toContain("C:/Users/dev/dir/a&b.md");
    expect(hrefs).toContain("C:/Users/dev/sub/file.md");
    expect(hrefs).toContain("C:/Users/dev/self.md");
    expect(hrefs.some((href) => href?.includes("//Users//") || href?.includes("/&"))).toBe(false);
    expect(chips.some((chip) => chip.getAttribute("aria-label")?.includes("a&b.md"))).toBe(true);
    expect(chips.some((chip) => chip.getAttribute("aria-label")?.includes("inline.ts"))).toBe(true);

    const selfChip = screen.container.querySelector<HTMLAnchorElement>(
      'a.chat-markdown-file-link[href="C:/Users/dev/self.md"]',
    );
    expect(selfChip).not.toBeNull();
    const selfWrapper = selfChip?.parentElement?.closest("[data-markdown-copy]");
    expect(selfWrapper).not.toBeNull();
    expect(selfWrapper?.querySelector(".whitespace-normal")).toBeNull();
  });

  it("percent-encodes URL-significant characters in homeDirectory when expanding ~/ links", async () => {
    await using screen = await render(
      <TaskboardMarkdown text="See [notes](~/notes.md)" threadRef={hashHomeThreadRef} />,
    );

    const chip = screen.container.querySelector<HTMLAnchorElement>(
      'a.chat-markdown-file-link[href="/home/dev#ops/notes.md"]',
    );
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("aria-label")).toContain("notes.md");
  });

  it("keeps home-relative links inert when homeDirectory is not yet known", async () => {
    await using screen = await render(
      <TaskboardMarkdown text="See [notes](~/notes.md)" threadRef={noHomeThreadRef} />,
    );

    expect(screen.container.textContent).toContain("notes");
    expect(screen.container.querySelector("a")).toBeNull();
  });
});
