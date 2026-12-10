import { describe, expect, it } from "vite-plus/test";

import { scoreSlashSkillQuery } from "./composerSlashSkillSearch";

describe("scoreSlashSkillQuery", () => {
  it("matches decomposed and composed text alike", () => {
    const skill = {
      name: "hangul-review",
      path: "/tmp/hangul-review/SKILL.md",
      enabled: true,
      displayName: "한글 리뷰".normalize("NFD"),
      description: "Café notes",
    };

    expect(scoreSlashSkillQuery(skill, "skill:한글")).not.toBeNull();
    expect(scoreSlashSkillQuery(skill, "café".normalize("NFD"))).not.toBeNull();
  });
});
