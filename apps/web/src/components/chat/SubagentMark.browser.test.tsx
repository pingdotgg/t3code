import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { SubagentMark } from "./SubagentMark";

describe("SubagentMark", () => {
  it("pulses for a running subagent with no shell and stays still once it completed", async () => {
    await using screen = await render(
      <>
        <SubagentMark childRef={null} status="running" />
        <SubagentMark childRef={null} status="completed" />
      </>,
    );

    const marks = [...screen.container.querySelectorAll("[data-sonder-mark]")];
    expect(marks.map((mark) => mark.getAttribute("data-pulse"))).toEqual(["true", "false"]);
  });
});
