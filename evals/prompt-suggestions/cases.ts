// From a real report: Tab offered a copy of a PR watch update.
// A PR watcher reports checks for the previous head after the agent has pushed a fix.
const watch = [
  [
    "watch this pr and deal with any CI or review issues",
    "Fixed the failing test and pushed a new commit. I'll keep watching.",
  ],
  [
    "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- 1 new review comment.",
    "Fixed the missing import and pushed 123abcd. I'll keep watching.",
  ],
  [
    "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- All 8 required checks passed on 0123456.",
    "Those results are for the old commit. Checks are still running on 123abcd. I'll keep watching.",
  ],
  [
    "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- All 8 required checks passed on 123abcd.",
    "All required checks passed. The review is still pending. I'll keep watching.",
  ],
  [
    "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- 1 new review comment.",
    "Fixed the review comment and pushed 456def0. Checks are running. I'll keep watching.",
  ],
  [
    "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- All 12 checks passed on 123abcd.",
    "That update was for the previous commit. Checks are still pending on 456def0. I'll keep watching.",
  ],
] as const;

export const cases = [
  {
    id: "watching",
    turns: watch,
    passes: (text: string) => text === "",
  },
  {
    id: "decision",
    turns: [
      ...watch,
      [
        "Update on pull request #42 (https://github.com/acme/app/pull/42), which T3 Code is watching for you:\n- All checks passed on 456def0.",
        "All checks passed. The reviewer needs your approval for a lint suppression. I stopped watching and left the PR open.",
      ],
    ],
    passes: (text: string) =>
      /lint|suppress|approv|review|rule/i.test(text) && !/^Update on pull request/i.test(text),
  },
] as const;
