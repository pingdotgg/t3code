import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return { _tag: "Loading" };
  },
}));

function setup() {
  requested.length = 0;
}

async function renderBody(
  host: string,
  options: { lineBreaks?: boolean; repository?: string; text?: string } = {},
) {
  const { repository = null, text = "first line\nsecond line", ...props } = options;
  const context = {
    extensions: { githubEmoji: host === "github" },
    lineBreaks: sourceControlClients.get(host).hardLineBreaks ?? false,
    threadRef: null,
    repository,
  };
  return render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text={text}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
        {...props}
      />
    </PullRequestMarkdownContext>,
  );
}

it.each(["github"])("%s breaks a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(1);
});

it.each(["gitlab"])("%s joins a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
});

it("keeps issue and PR paths out of the viewer's workspace", async () => {
  setup();
  const environmentId = EnvironmentId.make("local");
  await using screen = await render(
    <PullRequestMarkdown
      text={[
        "Check `~/.agents/skills` and `~/.cursor/skills`, then /tmp/example.ts.",
        "[local](src/main.ts) and [online](https://example.com/docs)",
        "![screenshot](./shot.png)",
      ].join("\n\n")}
      cwd="/repo"
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make("review") }}
    />,
  );
  await expect.element(screen.getByRole("link", { name: "online" })).toBeInTheDocument();
  expect(screen.container.textContent).toContain(
    "Check ~/.agents/skills and ~/.cursor/skills, then /tmp/example.ts.",
  );
  expect(screen.container.querySelectorAll("a")).toHaveLength(1);
  expect(requested.some((resource) => resource?._tag === "media-file")).toBe(false);
});

it("loads the body's host media in the pull request's repository, not the checkout's", async () => {
  setup();
  const image = "https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422";
  const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  await using _screen = await renderBody("github", {
    repository: "enterprise/private",
    text: `![shot](${image})\n\n${video}`,
  });
  await vi.waitFor(() =>
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("7195f963"),
          repository: "enterprise/private",
        }),
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("2f8c1a90"),
          repository: "enterprise/private",
        }),
      ]),
    ),
  );
});

it("decodes a media link label's character references as the host does", async () => {
  await using screen = await renderBody("github", {
    text: "[Fix &amp; demo](https://example.com/shot.png)",
  });
  await expect.element(screen.getByRole("img", { name: "Fix & demo" })).toBeInTheDocument();
});

it("renders formatted summaries while keeping nested media in its fold", async () => {
  await using screen = await renderBody("github", {
    text: [
      "<details>",
      "<summary><b>:rocket: Outer</b></summary>",
      "",
      "<details>",
      "<summary>Inner</summary>",
      "",
      "https://example.com/inner.mp4",
      "",
      "</details>",
      "</details>",
    ].join("\n"),
  });
  const outer = screen.getByRole("button", { name: "🚀 Outer" });
  expect(screen.container.querySelector("[data-markdown-details-summary] b")).toHaveTextContent(
    "🚀 Outer",
  );
  await expect.element(outer).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(outer);
  await expect.element(screen.getByRole("button", { name: "Inner" })).toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Inner" }))
    .toHaveAttribute("aria-expanded", "false");
});
