import { expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ActorAvatarImage } from "./pullRequestPresentation";

const ASSET_URL = "/api/assets/signed-avatar";
const AVATAR = "https://git.example.test/uploads/-/system/user/avatar/857/avatar.png";

it("tries the host's own avatar URL when the signed asset cannot load, then initials", async () => {
  // Hidden, so the lazy images never load on their own and each failure is the one dispatched here.
  await using screen = await render(
    <div hidden>
      <ActorAvatarImage sources={[ASSET_URL, AVATAR]} login="ada" className={undefined} />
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
