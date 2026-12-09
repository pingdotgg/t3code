import { describe, expect, it } from "vite-plus/test";

import { DRAFT_HERO_PROJECT_SLOT, splitDraftHeroHeading } from "./draftHeroHeading.ts";

describe("splitDraftHeroHeading", () => {
  it("keeps spaced prepositions and punctuation beside the project in English", () => {
    expect(splitDraftHeroHeading(`What should we build in ${DRAFT_HERO_PROJECT_SLOT}?`)).toEqual({
      firstLine: "What should we build",
      lead: "in ",
      trail: "?",
      lastLine: "",
    });
  });

  it("keeps spaced punctuation attached to the project line in French", () => {
    expect(
      splitDraftHeroHeading(`Que devons-nous construire dans ${DRAFT_HERO_PROJECT_SLOT} ?`),
    ).toEqual({
      firstLine: "Que devons-nous construire",
      lead: "dans ",
      trail: " ?",
      lastLine: "",
    });
  });

  it("keeps a short unspaced prefix beside the project and moves the spaced suffix to the last line in Chinese", () => {
    expect(splitDraftHeroHeading(`要在 ${DRAFT_HERO_PROJECT_SLOT} 中构建什么？`)).toEqual({
      firstLine: "",
      lead: "要在 ",
      trail: "",
      lastLine: "中构建什么？",
    });
  });

  it("omits empty leading lines and wraps spaced predicates in Japanese", () => {
    expect(splitDraftHeroHeading(`${DRAFT_HERO_PROJECT_SLOT} で何を作りますか？`)).toEqual({
      firstLine: "",
      lead: "",
      trail: "",
      lastLine: "で何を作りますか？",
    });
  });

  it("keeps a short attached particle on the project line and moves the rest below in Korean", () => {
    expect(splitDraftHeroHeading(`${DRAFT_HERO_PROJECT_SLOT}에서 무엇을 만들까요?`)).toEqual({
      firstLine: "",
      lead: "",
      trail: "에서",
      lastLine: "무엇을 만들까요?",
    });
  });

  it("moves trailing spaced words below the project in German", () => {
    expect(splitDraftHeroHeading(`Was sollen wir in ${DRAFT_HERO_PROJECT_SLOT} bauen?`)).toEqual({
      firstLine: "Was sollen wir",
      lead: "in ",
      trail: "",
      lastLine: "bauen?",
    });
  });

  it("moves long unspaced prefixes above the project so they cannot squeeze the project name", () => {
    expect(splitDraftHeroHeading(`这是一个很长的前缀${DRAFT_HERO_PROJECT_SLOT}？`)).toEqual({
      firstLine: "这是一个很长的前缀",
      lead: "",
      trail: "？",
      lastLine: "",
    });
  });
});
