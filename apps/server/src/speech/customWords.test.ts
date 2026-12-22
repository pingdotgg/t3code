import { expect, it } from "vite-plus/test";
import { makeSpeechTextCorrector } from "./customWords.ts";

it("corrects each streaming partial the same as a fresh corrector would", () => {
  const words = ["GitHub", "Kubernetes"];
  const partials = [
    "git",
    "git hub",
    "git hubs",
    "Git hub's",
    "git hub's kuber",
    "GIT HUB kubernetis",
    "git hub's kubernetis, git",
  ];
  const reused = makeSpeechTextCorrector(words);
  for (const text of partials) {
    expect(reused(text)).toBe(makeSpeechTextCorrector(words)(text));
  }
  expect(reused("git hub's kubernetis")).toBe("GitHub's Kubernetes");
});

it("prefers the longest exact match while keeping shorter fuzzy ties", () => {
  const correct = (terms: readonly string[], text: string) =>
    makeSpeechTextCorrector(
      terms,
      terms.map((term) => ({ term, aliases: [] })),
    )(text);

  expect(correct(["GitHub", "GitHub Actions"], "git hub actions")).toBe("GitHub Actions");
  expect(correct(["T3", "T3 Code"], "t 3 code")).toBe("T3 Code");
  expect(correct(["T3", "T3 Code"], "t 3 codex")).toBe("T3 codex");
  expect(correct(["PostgreSQL"], "postgres is fast")).toBe("PostgreSQL is fast");
  expect(correct(["Claude"], "ask cloud a question")).toBe("ask Claude a question");
});
