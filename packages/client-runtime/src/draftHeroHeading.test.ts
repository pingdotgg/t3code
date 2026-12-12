import { describe, expect, it } from "vite-plus/test";

import { DRAFT_HERO_PROJECT_SLOT as P, splitDraftHeroHeading } from "./draftHeroHeading.ts";

describe("splitDraftHeroHeading", () => {
  it.each([
    [`What should we build in ${P}?`, ["What should we build", "in ", "?", ""]],
    [`Que devons-nous construire dans ${P} ?`, ["Que devons-nous construire", "dans ", " ?", ""]],
    [`Was sollen wir in ${P} bauen?`, ["Was sollen wir", "in ", "", "bauen?"]],
    [`要在 ${P} 中构建什么？`, ["要在 ", "", "", "中构建什么？"]],
    [`${P} で何を作りますか？`, ["", "", "", "で何を作りますか？"]],
    [`${P}에서 무엇을 만들까요?`, ["", "", "에서", "무엇을 만들까요?"]],
  ])(
    "keeps only short text beside the project in %s",
    (heading, [firstLine, lead, trail, lastLine]) => {
      expect(splitDraftHeroHeading(heading)).toEqual({ firstLine, lead, trail, lastLine });
    },
  );
});
