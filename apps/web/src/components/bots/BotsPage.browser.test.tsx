import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { BotsPage } from "./BotsPage";

vi.mock("../../env", () => ({
  isElectron: true,
}));
vi.mock("./useBotsEnvironment", () => ({
  useBotsEnvironment: () => ({
    connected: [{ environmentId: "env-1", label: "Local" }],
    environmentId: "env-1",
  }),
}));
vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: undefined, isPending: false, error: null }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
}));

describe("BotsPage", () => {
  it("reserves the native window-control inset in the header on Electron", async () => {
    await using _screen = await render(<BotsPage />);
    await vi.waitFor(() => {
      const header = document.querySelector("header");
      expect(header).not.toBeNull();
      expect(header?.className).toContain("drag-region");
      expect(header?.className).toContain("wco:pr-(--workspace-native-controls-inset)");
    });
  });

  it("does not render the exceptions inbox while the lab is off", async () => {
    await using _screen = await render(<BotsPage />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No bots yet");
    });
    expect(document.body.textContent).not.toContain("Exceptions inbox");
  });

  it("does not render run reports when botRunReportsEnabled is off", async () => {
    await using _screen = await render(<BotsPage />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No bots yet");
    });
    expect(document.querySelector("[data-testid='bot-run-reports-panel']")).toBeNull();
    expect(document.body.textContent).not.toContain("Run reports");
  });

  it("does not render the bot profile panel by default", async () => {
    await using _screen = await render(<BotsPage />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No bots yet");
    });
    expect(document.body.textContent).not.toContain("Bot profile");
  });

  it("does not render the procedures panel while the lab is off", async () => {
    await using screen = await render(<BotsPage />);
    await expect.element(screen.getByText("No bots yet")).toBeVisible();
    expect(document.body.textContent).not.toContain("Saved procedures");
  });

  it("does not render the deliverables panel while the lab is off", async () => {
    await using screen = await render(<BotsPage />);
    await expect.element(screen.getByText("No bots yet")).toBeVisible();
    expect(document.body.textContent).not.toContain("Bot deliverables");
  });

  it("does not render the event connector panel while the lab is off", async () => {
    await using screen = await render(<BotsPage />);
    await expect.element(screen.getByText("No bots yet")).toBeVisible();
    expect(document.body.textContent).not.toContain("GitHub event connectors");
  });

  it("does not render the memory proposals inbox while the lab is off", async () => {
    await using screen = await render(<BotsPage />);
    await expect.element(screen.getByText("No bots yet")).toBeVisible();
    expect(document.body.textContent).not.toContain("Memory proposals");
  });

  it("does not render the in-flight panel when the setting is off by default", async () => {
    await using _screen = await render(<BotsPage />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No bots yet");
    });
    expect(document.body.textContent).not.toContain("In-flight");
  });
});
