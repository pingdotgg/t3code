import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import type { PullRequestActor } from "@t3tools/contracts";

import { act, render } from "../../../test/render";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import { PersonAvatar, PersonAvatarStack, type PersonAvatarSize } from "./PersonAvatar";

const PHOTO =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const BROKEN = "data:image/png;base64,AAAA";

const avatarsIn = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-person-avatar]"));
const avatarIn = (container: HTMLElement) => {
  const [avatar] = avatarsIn(container);
  if (avatar === undefined) throw new Error("no avatar rendered");
  return avatar;
};
const photoIn = (avatar: HTMLElement) => avatar.querySelector("img");
const photoOpacity = (avatar: HTMLElement) => {
  const photo = photoIn(avatar);
  return photo === null ? null : getComputedStyle(photo).opacity;
};

const actor = (login: string, avatarUrl: string | null): PullRequestActor => ({
  login,
  name: "Someone Else",
  avatarUrl,
});

describe("PersonAvatar photo", () => {
  it("shows the photo once it loads, in place of the initials", async () => {
    await using screen = await render(<PersonAvatar name="Amara Okafor" imageUrl={PHOTO} />, {
      router: false,
    });
    const avatar = avatarIn(screen.container);
    await vi.waitFor(() => expect(photoOpacity(avatar)).toBe("1"));
    expect(photoIn(avatar)?.getAttribute("src")).toBe(PHOTO);
    expect(avatar.textContent).toBe("");
  });

  it("falls back to the initials when the photo fails, and does not retry the same URL", async () => {
    await using screen = await render(<PersonAvatar name="Amara Okafor" imageUrl={BROKEN} />, {
      router: false,
    });
    const avatar = avatarIn(screen.container);
    await vi.waitFor(() => expect(photoIn(avatar)).toBeNull());
    expect(avatar.textContent).toBe("AO");

    await screen.rerender(<PersonAvatar name="Amara Okafor" imageUrl={BROKEN} size="md" />);
    expect(photoIn(avatarIn(screen.container))).toBeNull();
    expect(avatarIn(screen.container).textContent).toBe("AO");
  });

  it("tries a different URL after one failed", async () => {
    await using screen = await render(<PersonAvatar name="Amara Okafor" imageUrl={BROKEN} />, {
      router: false,
    });
    await vi.waitFor(() => expect(photoIn(avatarIn(screen.container))).toBeNull());

    await screen.rerender(<PersonAvatar name="Amara Okafor" imageUrl={PHOTO} />);
    await vi.waitFor(() => expect(photoOpacity(avatarIn(screen.container))).toBe("1"));
  });

  it("shows initials with no photo element for a missing or empty URL", async () => {
    await using screen = await render(
      <>
        <PersonAvatar name="biruk" />
        <PersonAvatar name="biruk" imageUrl={null} />
        <PersonAvatar name="biruk" imageUrl="" />
      </>,
      { router: false },
    );
    const avatars = avatarsIn(screen.container);
    expect(avatars.map((avatar) => avatar.textContent)).toEqual(["B", "B", "B"]);
    expect(screen.container.querySelector("img")).toBeNull();
  });

  it("keeps the initials, at a fixed size, until the browser reports the photo loaded", async () => {
    // A lazy image far below the viewport is never requested, so the request never answers.
    const container = document.createElement("div");
    container.style.marginTop = "100000px";
    await using screen = await render(
      <PersonAvatar name="Amara Okafor" imageUrl="http://127.0.0.1:1/never-requested.png" />,
      { container, router: false },
    );
    const avatar = avatarIn(screen.container);
    const before = avatar.getBoundingClientRect();
    expect(avatar.textContent).toBe("AO");
    expect(photoOpacity(avatar)).toBe("0");

    await act(() => photoIn(avatar)?.dispatchEvent(new Event("load")));
    expect(photoOpacity(avatar)).toBe("1");
    expect(avatar.textContent).toBe("");
    const after = avatar.getBoundingClientRect();
    expect([after.width, after.height]).toEqual([before.width, before.height]);
  });

  it("goes back to the initials when a loaded photo's URL changes to one still pending", async () => {
    const container = document.createElement("div");
    container.style.marginTop = "100000px";
    await using screen = await render(
      <PersonAvatar name="Amara Okafor" imageUrl="http://127.0.0.1:1/first.png" />,
      { container, router: false },
    );
    const avatar = avatarIn(screen.container);
    await act(() => photoIn(avatar)?.dispatchEvent(new Event("load")));
    expect(avatar.textContent).toBe("");

    await screen.rerender(
      <PersonAvatar name="Amara Okafor" imageUrl="http://127.0.0.1:1/second.png" />,
    );
    expect(avatar.textContent).toBe("AO");
    expect(photoOpacity(avatar)).toBe("0");
  });
});

describe("PersonAvatar fallback", () => {
  it("shows a question mark on the neutral tone for a missing or blank name", async () => {
    await using screen = await render(
      <>
        <PersonAvatar name={null} />
        <PersonAvatar name="   " />
      </>,
      { router: false },
    );
    for (const avatar of avatarsIn(screen.container)) {
      expect(avatar.textContent).toBe("?");
      expect(avatar.classList.contains("bg-muted-foreground/15")).toBe(true);
    }
  });

  it("puts each tone index on its own theme variable tint and text colour", async () => {
    // Names chosen by their FNV-1a index, computed independently: a=4, biruk=2, amara okafor=3,
    // octocat=0, jane=1; a missing name is 5.
    const cases: ReadonlyArray<readonly [string | null, string, string]> = [
      ["octocat", "bg-primary/15", "text-primary"],
      ["jane", "bg-info/15", "text-info-foreground"],
      ["biruk", "bg-success/15", "text-success-foreground"],
      ["amara okafor", "bg-warning/15", "text-warning-foreground"],
      ["a", "bg-destructive/15", "text-destructive-foreground"],
      [null, "bg-muted-foreground/15", "text-muted-foreground"],
    ];
    await using screen = await render(
      <>
        {cases.map(([name]) => (
          <PersonAvatar key={name ?? "none"} name={name} />
        ))}
      </>,
      { router: false },
    );
    const avatars = avatarsIn(screen.container);
    cases.forEach(([, background, text], index) => {
      expect(avatars[index]?.classList.contains(background)).toBe(true);
      expect(avatars[index]?.classList.contains(text)).toBe(true);
    });
  });

  it("gives the same name the same tone however it is cased or padded", async () => {
    await using screen = await render(
      <>
        <PersonAvatar name="Amara Okafor" />
        <PersonAvatar name="  amara okafor " />
      </>,
      { router: false },
    );
    const [first, second] = avatarsIn(screen.container);
    expect(first?.className).toBe(second?.className);
  });

  it("draws the tint and text from the active theme's variables", async () => {
    await using screen = await render(<PersonAvatar name="biruk" />, { router: false });
    const avatar = avatarIn(screen.container);
    const probe = document.createElement("span");
    probe.className = "bg-success/15 text-success-foreground";
    document.body.append(probe);
    const expected = getComputedStyle(probe);
    expect(getComputedStyle(avatar).backgroundColor).toBe(expected.backgroundColor);
    expect(getComputedStyle(avatar).color).toBe(expected.color);
    probe.remove();
    expect(getComputedStyle(avatar).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  });
});

describe("PersonAvatar sizes", () => {
  it("measures 16, 20, 24 and 32 pixels for xs, sm, md and lg", async () => {
    const sizes: ReadonlyArray<readonly [PersonAvatarSize, number]> = [
      ["xs", 16],
      ["sm", 20],
      ["md", 24],
      ["lg", 32],
    ];
    await using screen = await render(
      <>
        {sizes.map(([size]) => (
          <PersonAvatar key={size} name="Amara Okafor" size={size} />
        ))}
      </>,
      { router: false },
    );
    const measured = avatarsIn(screen.container).map((avatar) => {
      const rect = avatar.getBoundingClientRect();
      return [rect.width, rect.height];
    });
    expect(measured).toEqual(sizes.map(([, px]) => [px, px]));
  });
});

describe("PersonAvatarStack", () => {
  const people = Array.from({ length: 5 }, (_, i) => ({
    key: `p${i}`,
    name: `Person ${i}`,
    imageUrl: null,
  }));

  it("shows only max avatars, overlapping, three by default", async () => {
    await using screen = await render(
      <>
        <PersonAvatarStack people={people} />
        <hr />
        <PersonAvatarStack people={people} max={2} />
      </>,
      { router: false },
    );
    const [byDefault, byTwo] = Array.from(screen.container.children).filter(
      (child) => child.tagName === "SPAN",
    );
    const defaultAvatars = avatarsIn(byDefault as HTMLElement);
    expect(defaultAvatars).toHaveLength(3);
    expect(avatarsIn(byTwo as HTMLElement)).toHaveLength(2);
    expect(defaultAvatars.map((avatar) => avatar.textContent)).toEqual(["P0", "P1", "P2"]);
    const rects = defaultAvatars.map((avatar) => avatar.getBoundingClientRect());
    expect((rects[1]?.left ?? 0) < (rects[0]?.right ?? 0)).toBe(true);
    expect((rects[2]?.left ?? 0) < (rects[1]?.right ?? 0)).toBe(true);
    expect(defaultAvatars.every((avatar) => avatar.classList.contains("ring-2"))).toBe(true);
  });

  it("shows everyone when there are fewer people than max", async () => {
    await using screen = await render(<PersonAvatarStack people={people.slice(0, 2)} max={5} />, {
      router: false,
    });
    expect(avatarsIn(screen.container)).toHaveLength(2);
  });

  it("renders nothing for an empty list, a zero max or a negative max", async () => {
    await using screen = await render(
      <>
        <PersonAvatarStack people={[]} />
        <PersonAvatarStack people={people} max={0} />
        <PersonAvatarStack people={people} max={-1} />
      </>,
      { router: false },
    );
    expect(screen.container.childElementCount).toBe(0);
  });
});

describe("PullRequestActorAvatar", () => {
  it("renders the shared avatar at 16 pixels with the login's initial and tone", async () => {
    await using screen = await render(
      <>
        <PullRequestActorAvatar actor={actor("amara-okafor", null)} className="ring-1" />
        <PersonAvatar name="amara-okafor" size="xs" className="ring-1" />
      </>,
      { router: false },
    );
    const [fromPullRequest, shared] = avatarsIn(screen.container);
    expect(fromPullRequest?.textContent).toBe("A");
    expect(fromPullRequest?.className).toBe(shared?.className);
    expect(fromPullRequest?.getBoundingClientRect().width).toBe(16);
  });

  it("shows a ghost for a missing actor, and the actor's photo when it loads", async () => {
    await using screen = await render(
      <>
        <PullRequestActorAvatar actor={null} />
        <PullRequestActorAvatar actor={actor("biruk", PHOTO)} />
      </>,
      { router: false },
    );
    const [ghost, withPhoto] = avatarsIn(screen.container);
    expect(ghost?.textContent).toBe("G");
    await vi.waitFor(() => expect(photoOpacity(withPhoto as HTMLElement)).toBe("1"));
  });

  it("falls back to the login's initial when the actor's photo fails", async () => {
    await using screen = await render(<PullRequestActorAvatar actor={actor("biruk", BROKEN)} />, {
      router: false,
    });
    const avatar = avatarIn(screen.container);
    await vi.waitFor(() => expect(photoIn(avatar)).toBeNull());
    expect(avatar.textContent).toBe("B");
  });
});
