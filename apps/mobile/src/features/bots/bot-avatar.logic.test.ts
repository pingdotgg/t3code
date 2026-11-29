import { describe, expect, it } from "vite-plus/test";

import {
  BOT_FACE_GEOMETRY,
  botAvatarWithCover,
  defaultBotFaceColor,
  roundedPolygonPath,
} from "./bot-avatar.logic";

const numbersIn = (path: string) => [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map(Number);

describe("bot faces", () => {
  it("softens every polygon corner with one curve that stays on its two edges", () => {
    expect(
      roundedPolygonPath(
        [
          [0, 0],
          [100, 0],
          [100, 100],
          [0, 100],
        ],
        10,
      ),
    ).toBe("M0 10 Q0 0 10 0 L90 0 Q100 0 100 10 L100 90 Q100 100 90 100 L10 100 Q0 100 0 90 Z");
    // A radius longer than half an edge stops at its midpoint instead of overshooting.
    expect(
      roundedPolygonPath(
        [
          [0, 0],
          [10, 0],
          [10, 10],
        ],
        50,
      ).startsWith("M5 5 Q0 0 5 0"),
    ).toBe(true);
  });

  it("keeps each face, its eyes and its badge inside the view box", () => {
    for (const [shape, face] of Object.entries(BOT_FACE_GEOMETRY)) {
      const points = [
        ...face.body.flatMap((path) => numbersIn(path.replace(/a\d+ \d+ 0 1 0 -?\d+ 0/g, ""))),
        ...face.eyes.left,
        ...face.eyes.right,
        ...face.badge,
      ];
      expect(
        points.every((value) => value >= 0 && value <= 100),
        shape,
      ).toBe(true);
      expect(face.eyes.left[0] < face.eyes.right[0], shape).toBe(true);
    }
  });

  it("gives light covers obsidian eyes and dark covers ivory ones", () => {
    expect(defaultBotFaceColor("black")).toBe("white");
    expect(defaultBotFaceColor("white")).toBe("black");
    expect(defaultBotFaceColor("sky")).toBe("black");
    expect(
      botAvatarWithCover({ shape: "bell", coverColor: "sky", faceColor: "black" }, "black"),
    ).toEqual({ shape: "bell", coverColor: "black", faceColor: "white" });
  });
});
