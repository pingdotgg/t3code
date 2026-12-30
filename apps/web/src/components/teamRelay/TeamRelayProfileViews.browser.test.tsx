import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import type {
  TeamRelayMyProfile,
  TeamRelayMyProfilePatch,
  TeamRelayPersonProfile,
  TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  BotCardView,
  PersonCardView,
  ProfileEditDialog,
  ProfilePanelView,
  StatusDialog,
  type ProfileViewer,
} from "./TeamRelayProfileViews";

const ADA = "a".repeat(64);
const GRACE = "b".repeat(64);
const BOT = "c".repeat(64);
const people: ReadonlyArray<TeamRelayChatPerson> = [
  { pubkey: ADA, displayName: "Ada L" },
  { pubkey: GRACE, displayName: "Grace" },
  { pubkey: BOT, displayName: "Helper", bot: true },
];
// Noon UTC: 7:00 AM in Detroit.
const NOW = Date.parse("2026-12-15T12:00:00Z");

const profile: TeamRelayPersonProfile = {
  pubkey: ADA,
  name: "Ada Lovelace",
  preferredName: "Ada",
  pronouns: "she/her",
  pronunciation: "AY-duh",
  title: "Director, Engines",
  department: { name: "Engineering" },
  manager: { name: "Grace Hopper", title: "CTO", pubkey: GRACE },
  timeZone: "America/Detroit",
  avatarUrl: null,
  email: "ada@example.test",
  workPhone: "(555) 010-0100",
  mobilePhone: "(555) 010-0199",
  hireDate: "2024-02-06",
  location: "Remote",
  aboutMe: "I write programs for engines.",
  links: [{ label: "Zoom link", url: "https://zoom.example.test/ada" }],
  directReportsCount: 1,
  status: null,
  managerChain: [{ name: "Grace Hopper", title: "CTO", pubkey: GRACE }],
  directReports: [{ name: "Charles Babbage", title: "Engineer", pubkey: null }],
  departments: [{ name: "Engineering" }],
  work: { assignedAssets: 3, openRequestedTickets: 2 },
};

const meeting: TeamRelayPersonStatus = {
  emoji: "🗓️",
  text: "In a meeting",
  expiresAt: null,
  dnd: true,
};

describe("profile cards", () => {
  it("shows the popover's fields and its two ways on", async () => {
    const opened: string[] = [];
    await using _ = await render(
      <PersonCardView
        pubkey={ADA}
        people={people}
        person={people[0]}
        card={profile}
        status={meeting}
        presence="online"
        now={NOW}
        me={false}
        onMessage={() => opened.push("message")}
        onViewProfile={() => opened.push("profile")}
      />,
    );
    await expect.element(page.getByText("Ada", { exact: true })).toBeVisible();
    await expect.element(page.getByText("she/her")).toBeVisible();
    await expect.element(page.getByText("Director, Engines")).toBeVisible();
    await expect.element(page.getByText("Active")).toBeVisible();
    await expect.element(page.getByText("In a meeting")).toBeVisible();
    await expect.element(page.getByText("Do Not Disturb")).toBeVisible();
    await expect.element(page.getByText("7:00 AM local time")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Message" }));
    await userEvent.click(page.getByRole("button", { name: "View full profile" }));
    expect(opened).toEqual(["message", "profile"]);
  });

  it("falls back to the relay's name and presence without TruSphere", async () => {
    await using _ = await render(
      <>
        <PersonCardView
          pubkey={ADA}
          people={people}
          person={people[0]}
          card={undefined}
          status={null}
          presence="away"
          now={NOW}
          me={false}
        />
        <ProfilePanelView
          pubkey={ADA}
          people={people}
          person={people[0]}
          profile={undefined}
          status={null}
          presence="away"
          now={NOW}
          onOpenPerson={() => {}}
        />
      </>,
    );
    await expect.element(page.getByText("Ada L").first()).toBeVisible();
    await expect.element(page.getByText("Away").first()).toBeVisible();
    await expect
      .element(
        page.getByText("More about this person shows here when The Hub is connected to TruSphere."),
      )
      .toBeVisible();
    await expect.element(page.getByText("Contact information")).not.toBeInTheDocument();
  });

  it("lays out the full profile like Slack's, with the org around them", async () => {
    const openedPeople: string[] = [];
    await using _ = await render(
      <ProfilePanelView
        pubkey={ADA}
        people={people}
        person={people[0]}
        profile={profile}
        status={meeting}
        presence="online"
        now={NOW}
        onMessage={() => {}}
        onOpenPerson={(pubkey) => openedPeople.push(pubkey)}
      />,
    );
    await expect.element(page.getByRole("heading", { name: /Ada/ })).toBeVisible();
    await expect.element(page.getByText("AY-duh")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "ada@example.test" }))
      .toHaveAttribute("href", "mailto:ada@example.test");
    await expect
      .element(page.getByRole("link", { name: "(555) 010-0100" }))
      .toHaveAttribute("href", "tel:5550100100");
    await expect.element(page.getByText("Feb 6, 2024 (2 years 10 months ago)")).toBeVisible();
    await expect.element(page.getByText("Remote")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "https://zoom.example.test/ada" }))
      .toHaveAttribute("target", "_blank");
    await expect.element(page.getByText("1 direct report")).toBeVisible();
    await expect.element(page.getByText("Charles Babbage")).toBeVisible();
    await expect.element(page.getByText("Open tickets they requested")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Grace Hopper" }));
    expect(openedPeople).toEqual([GRACE]);
    // Someone else's profile has no editing.
    await expect
      .element(page.getByRole("button", { name: "Set a status" }))
      .not.toBeInTheDocument();
  });

  it("falls back to initials when the profile photo fails to load", async () => {
    await using screen = await render(
      <ProfilePanelView
        pubkey={ADA}
        people={people}
        person={people[0]}
        profile={{ ...profile, avatarUrl: "data:text/plain,not-an-image" }}
        status={null}
        presence="online"
        now={NOW}
        onOpenPerson={() => {}}
      />,
    );
    await expect
      .poll(
        () => screen.container.querySelector("[data-profile-panel] [data-dm-avatar]")?.textContent,
      )
      .toBe("AL");
    expect(screen.container.querySelector("[data-profile-panel] img")).toBeNull();
  });

  it("previews one's own profile as a coworker sees it", async () => {
    function Own({ showMobile }: { readonly showMobile: boolean }) {
      const [viewer, setViewer] = useState<ProfileViewer>("self");
      return (
        <ProfilePanelView
          pubkey={ADA}
          people={people}
          person={people[0]}
          profile={profile}
          status={null}
          presence="online"
          now={NOW}
          own={{
            viewer,
            showMobile,
            onViewerChange: setViewer,
            onEdit: () => {},
            onSetStatus: () => {},
          }}
          onOpenPerson={() => {}}
        />
      );
    }
    await using _ = await render(<Own showMobile={false} />);
    await expect.element(page.getByRole("button", { name: "Set a status" })).toBeVisible();
    await expect.element(page.getByText("(555) 010-0199")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "View as" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "A coworker" }));
    await expect
      .element(page.getByText("This is how your profile looks to a coworker."))
      .toBeVisible();
    await expect.element(page.getByText("(555) 010-0199")).not.toBeInTheDocument();
    await expect.element(page.getByText("Open tickets they requested")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Set a status" }))
      .not.toBeInTheDocument();
  });

  it("round-trips an edit of one's own profile, sending only what changed", async () => {
    const sent: TeamRelayMyProfilePatch[] = [];
    function Harness() {
      const [mine, setMine] = useState<TeamRelayMyProfile>({
        pronouns: null,
        pronunciation: null,
        aboutMe: null,
        links: [],
        timeZone: "America/Detroit",
        showMobile: false,
        status: null,
      });
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Edit
          </button>
          <p data-testid="saved">{`${mine.pronunciation ?? ""}|${mine.links.map((l) => l.url).join(",")}`}</p>
          <ProfileEditDialog
            key={open ? "open" : "closed"}
            open={open}
            initial={mine}
            onOpenChange={setOpen}
            onSave={async (patch) => {
              sent.push(patch);
              setMine({ ...mine, ...patch } as TeamRelayMyProfile);
              return true;
            }}
          />
        </>
      );
    }
    await using _ = await render(<Harness />);
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.fill(page.getByLabelText("Name pronunciation"), "AY-duh");
    await userEvent.fill(page.getByLabelText("Link label"), "Zoom");
    await userEvent.fill(page.getByLabelText("Link address"), "http://zoom.example.test");
    await expect
      .element(page.getByText("Each link needs a label and an https address."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Link address"), "https://zoom.example.test");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .element(page.getByTestId("saved"))
      .toHaveTextContent("AY-duh|https://zoom.example.test");
    expect(sent).toEqual([
      { pronunciation: "AY-duh", links: [{ label: "Zoom", url: "https://zoom.example.test" }] },
    ]);
  });

  it("sets a status from a preset with its clear-after, and clears it", async () => {
    const saved: Array<TeamRelayPersonStatus | null> = [];
    function Harness() {
      const [current, setCurrent] = useState<TeamRelayPersonStatus | null>(null);
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open status
          </button>
          <StatusDialog
            key={open ? "open" : "closed"}
            open={open}
            current={current}
            now={() => NOW}
            onOpenChange={setOpen}
            onSave={async (status) => {
              saved.push(status);
              setCurrent(status);
              return true;
            }}
          />
        </>
      );
    }
    await using _ = await render(<Harness />);
    await userEvent.click(page.getByRole("button", { name: /In a meeting/ }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(saved[0]).toEqual({
      emoji: "🗓️",
      text: "In a meeting",
      expiresAt: new Date(NOW + 60 * 60_000).toISOString(),
      dnd: false,
    });
    await userEvent.click(page.getByRole("button", { name: "Open status" }));
    await userEvent.click(page.getByRole("button", { name: "Clear status" }));
    expect(saved[1]).toBeNull();
  });

  it("gives a bot a bot card from the relay's registry", async () => {
    await using _ = await render(
      <BotCardView
        pubkey={BOT}
        people={people}
        person={people[2]}
        bot={{
          pubkey: BOT,
          id: "bot-1",
          name: "Helper",
          kind: "team",
          ownerId: "p-ada",
          host: "d".repeat(64),
          registeredAt: "2026-12-01T00:00:00Z",
          approvedAt: "2026-12-01T00:00:00Z",
          approvedBy: "p-admin",
          disabledAt: null,
          disabledBy: null,
        }}
        mine
      />,
    );
    await expect.element(page.getByText("Helper")).toBeVisible();
    await expect.element(page.getByText("Bot", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Your team bot")).toBeVisible();
  });
});
