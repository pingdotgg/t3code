import { BotAvatarShape } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { BotAvatar } from "./BotAvatar";

describe("BotAvatar", () => {
  it.each(BotAvatarShape.literals)("draws a %s face with two pill eyes", async (shape) => {
    await using screen = await render(
      <BotAvatar avatar={{ shape, coverColor: "teal", faceColor: "black" }} name="Pebble" />,
    );

    const face = screen.getByRole("img", { name: "Pebble" });
    await expect.element(face).toHaveAttribute("data-shape", shape);
    const svg = face.element();
    expect(svg.querySelectorAll("rect[rx='2.75']")).toHaveLength(2);
    expect(svg.querySelector("[data-slot=bot-avatar-primary]")).toBeNull();
  });

  it("gives a dark cover ivory eyes and marks the primary bot", async () => {
    await using screen = await render(
      <BotAvatar
        avatar={{ shape: "bell", coverColor: "black", faceColor: "white" }}
        name="Night"
        size="xl"
        primary
      />,
    );

    const face = screen.getByRole("img", { name: "Night, primary bot" });
    await expect.element(face).toBeVisible();
    const svg = face.element();
    expect(svg.querySelector("rect[rx='2.75']")?.getAttribute("fill")).toBe("#F4F1EA");
    expect(svg.querySelector("[data-slot=bot-avatar-primary]")).not.toBeNull();
  });

  it("stays out of the accessibility tree without a name", async () => {
    await using screen = await render(
      <BotAvatar avatar={{ shape: "circle", coverColor: "rose", faceColor: "black" }} />,
    );

    expect(screen.container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });
});
