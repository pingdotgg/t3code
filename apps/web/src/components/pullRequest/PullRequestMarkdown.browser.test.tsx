import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { type AssetResource, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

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
    extensions: {},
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

it("keeps videos and captions inside the collapsible details section", async () => {
  await using screen = await renderBody("github", {
    text: [
      "<details>",
      "<summary>Videos</summary>",
      "",
      "First caption",
      "",
      "https://example.com/first.mp4",
      "",
      "Second caption",
      "",
      '<video src="https://example.com/second.mp4"></video>',
      "",
      "</details>",
      "",
      "Outside",
    ].join("\n"),
  });
  const toggle = screen.getByRole("button", { name: "Videos" });
  await expect.element(toggle).toBeVisible();
  await expect.element(screen.getByText("Outside")).toBeVisible();
  expect(screen.container.querySelector("video")).toBeNull();
  await toggle.click();
  await expect.element(screen.getByText("First caption")).toBeVisible();
  await expect.element(screen.getByText("Second caption")).toBeVisible();
  const content = screen.container.querySelector("[data-markdown-details-content]");
  expect(content?.querySelectorAll("video")).toHaveLength(2);
  await toggle.click();
  await expect.element(screen.getByRole("button", { name: "Videos" })).toBeVisible();
});
