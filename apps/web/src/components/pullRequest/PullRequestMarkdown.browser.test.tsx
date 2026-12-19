import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { type AssetResource, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import type { MarkdownExtensions } from "~/markdown/wordsHast";

import { render } from "../../../test/render";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { pullRequestMarkdownExtensions } from "./pullRequestMarkdown.logic";

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
const signing = vi.hoisted(() => ({ failed: false }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return signing.failed ? { _tag: "Failure" } : { _tag: "Loading" };
  },
}));

function setup() {
  requested.length = 0;
  signing.failed = false;
}

async function renderBody(
  host: string,
  options: {
    lineBreaks?: boolean;
    repository?: string;
    text?: string;
    extensions?: MarkdownExtensions;
  } = {},
) {
  const {
    repository = null,
    text = "first line\nsecond line",
    extensions = {},
    ...props
  } = options;
  const context = {
    extensions,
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

it("resolves and proxies a GitLab project upload in the change request's repository", async () => {
  setup();
  const secret = "648d97c6eef5fc5df8d1004565b3ee5a";
  await using _screen = await renderBody("gitlab", {
    repository: "group/sub/project",
    extensions: pullRequestMarkdownExtensions({
      provider: "gitlab",
      url: "https://gitlab.example.test/group/sub/project/-/merge_requests/7",
    }),
    text: `![shot](/uploads/${secret}/shot.png)`,
  });
  await vi.waitFor(() =>
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _tag: "github-media",
          cwd: "/repo",
          url: `https://gitlab.example.test/group/sub/project/uploads/${secret}/shot.png`,
          repository: "group/sub/project",
        }),
      ]),
    ),
  );
});

it("loads an upload-shaped image directly with its query when the server cannot sign it", async () => {
  setup();
  signing.failed = true;
  const src =
    "https://cdn.example.test/assets/blog/uploads/648d97c6eef5ce5df8d1004565b3ee5a/photo.png?sig=abc";
  await using screen = await renderBody("github", { text: `![shot](${src})` });
  await expect.element(screen.getByRole("img", { name: "shot" })).toHaveAttribute("src", src);
});

it("decodes a media link label's character references as the host does", async () => {
  await using screen = await renderBody("github", {
    text: "[Fix &amp; demo](https://example.com/shot.png)",
  });
  await expect.element(screen.getByRole("img", { name: "Fix & demo" })).toBeInTheDocument();
});
