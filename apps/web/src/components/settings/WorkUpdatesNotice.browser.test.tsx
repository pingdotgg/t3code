import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useWorkUpdatesDescription } from "./WorkUpdatesNotice";

function Description({
  state,
}: {
  readonly state: Pick<DesktopUpdateState, "workFeedProblem" | "message">;
}) {
  return <p data-testid="description">{useWorkUpdatesDescription(state) ?? "public build"}</p>;
}

describe("Work update copy in Settings → Updates", () => {
  it("links to the TruSphere connection when this app isn't connected", async () => {
    await using screen = await render(
      <Description
        state={{
          workFeedProblem: "not-connected",
          message: "Connect to TruSphere to get Work updates.",
        }}
      />,
    );
    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("Connect to TruSphere to get Work updates. Open TruSphere connection");
    const link = screen.getByTestId("work-updates-connect");
    await expect.element(link).toHaveAttribute("href", "/settings/messaging#trusphere-connection");
  });

  it("says when Work updates are off for this person", async () => {
    await using screen = await render(
      <Description state={{ workFeedProblem: "disabled", message: "ignored" }} />,
    );
    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("Work updates aren't enabled for you. Ask an admin to turn them on.");
  });

  it("says when the channel has no build yet, which is not an error", async () => {
    await using screen = await render(
      <Description state={{ workFeedProblem: "not-published", message: null }} />,
    );
    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("No Work update published yet.");
  });

  it("shows the channel's error, and nothing for a public build", async () => {
    await using screen = await render(
      <Description
        state={{
          workFeedProblem: "error",
          message: "Couldn't reach the Work update channel: HTTP 500",
        }}
      />,
    );
    await expect
      .element(screen.getByTestId("description"))
      .toHaveTextContent("Couldn't reach the Work update channel: HTTP 500");
    await screen.rerender(<Description state={{ message: null }} />);
    await expect.element(screen.getByTestId("description")).toHaveTextContent("public build");
  });
});
