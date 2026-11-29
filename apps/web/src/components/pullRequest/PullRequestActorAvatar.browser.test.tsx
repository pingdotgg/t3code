import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const ASSET_URL = "/api/assets/signed-avatar";
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: () => ({ _tag: "Success", url: ASSET_URL }) as never,
}));

import { act, render } from "../../../test/render";
import { PullRequestActorAvatar, PullRequestAvatarSourceContext } from "./pullRequestPresentation";

const AVATAR = "https://git.example.test/uploads/-/system/user/avatar/857/avatar.png";

it("tries the host's own avatar URL when the server cannot load it, then initials", async () => {
  // Hidden, so the lazy images never load on their own and each failure is the one dispatched here.
  await using screen = await render(
    <div hidden>
      <PullRequestAvatarSourceContext
        value={{
          environmentId: EnvironmentId.make("environment"),
          cwd: "/repo",
          repository: "g/p",
        }}
      >
        <PullRequestActorAvatar actor={{ login: "ada", name: null, avatarUrl: AVATAR }} />
      </PullRequestAvatarSourceContext>
    </div>,
  );
  const image = () => screen.container.querySelector("img");
  expect(image()?.getAttribute("src")).toBe(ASSET_URL);

  await act(() => image()!.dispatchEvent(new Event("error")));
  expect(image()?.getAttribute("src")).toBe(AVATAR);

  await act(() => image()!.dispatchEvent(new Event("error")));
  expect(image()).toBeNull();
  expect(screen.container.textContent).toBe("A");
});
