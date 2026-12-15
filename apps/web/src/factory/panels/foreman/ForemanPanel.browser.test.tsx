import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { decodeFactoryStatus, type FactoryStatus } from "../../types";
import fixture from "../../fixtures/factory-status.synthetic.json";
import { ForemanPanel } from "../ForemanPanel";

const NOW = 1_765_814_400_000;
const STORAGE_KEY = "infinitearch.factory.foreman.synthetic-almanac";
const FIXTURE = Result.getOrThrow(decodeFactoryStatus(JSON.stringify(fixture)));
const PROJECT = FIXTURE.projects.find((project) => project.key === "synthetic-almanac");
if (PROJECT === undefined) throw new Error("The synthetic fixture needs the Almanac project.");
const STATUS: FactoryStatus = {
  ...FIXTURE,
  projects: [PROJECT],
  agents: FIXTURE.agents.filter((agent) => agent.project === PROJECT.key),
  ...(FIXTURE.foremen === undefined
    ? {}
    : { foremen: FIXTURE.foremen.filter((foreman) => foreman.project === PROJECT.key) }),
};

const renderPanel = (status: FactoryStatus = STATUS) =>
  render(<ForemanPanel status={status} now={NOW} />);

describe("Foreman panel", () => {
  it("checklist 1: chooses a project chat and persists that choice", async () => {
    localStorage.removeItem(STORAGE_KEY);
    const chat = FIXTURE.agents.find((agent) => agent.kind === "chat");
    if (chat === undefined) throw new Error("The synthetic fixture needs a chat.");
    const status = {
      ...FIXTURE,
      agents: [
        ...FIXTURE.agents,
        { ...chat, key: "synthetic-other-chat", title: "Synthetic other chat" },
      ],
    };
    await using screen = await renderPanel(status);

    await userEvent.click(screen.getByRole("combobox", { name: "Foreman chat Synthetic Almanac" }));
    await expect
      .element(screen.getByRole("option", { name: "Synthetic other chat" }))
      .toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "Synthetic other chat" }));

    expect(localStorage.getItem(STORAGE_KEY)).toBe("synthetic-other-chat");
  });

  it("checklist 2: shows the selected Foreman's latest reply, state and update time", async () => {
    localStorage.removeItem(STORAGE_KEY);
    await using screen = await renderPanel();

    await expect
      .element(screen.getByText("Wave 2 is moving. Two reviews are waiting."))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Working")).toBeInTheDocument();
    await expect.element(screen.getByText("2m ago")).toBeInTheDocument();
  });

  it("checklist 3: keeps the message box visible without a chat and explains unavailable sending", async () => {
    localStorage.setItem(STORAGE_KEY, "");
    await using screen = await renderPanel();

    expect(screen.getByRole("textbox", { name: "Message the Foreman" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect
      .element(screen.getByText("Message delivery is not collected yet."))
      .toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Steer the running turn" }));
    await expect
      .element(screen.getByRole("switch", { name: "Steer the running turn" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("checklist 4: does not turn a row key into an unsafe Orca or thread destination", async () => {
    localStorage.removeItem(STORAGE_KEY);
    await using screen = await renderPanel();

    expect(screen.getByRole("button", { name: "Open in Orca" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open as thread" })).toBeDisabled();
    await expect
      .element(screen.getByText("A safe destination is not collected yet."))
      .toBeInTheDocument();
  });
});
