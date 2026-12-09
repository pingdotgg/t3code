import { describe, expect, it } from "vite-plus/test";

import { mergeRequestFeedbackPrompt } from "./mergeRequestFeedbackPrompt";

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

describe("mergeRequestFeedbackPrompt", () => {
  it("lists unresolved discussions and others' comments only", () => {
    const prompt = mergeRequestFeedbackPrompt({
      url: "https://gitlab.example.com/a/-/merge_requests/1",
      title: "Fix login",
      viewerLogin: "me",
      activity: {
        reviewThreads: [
          {
            id: "t1",
            path: "src/login.ts",
            line: 12,
            side: "RIGHT",
            isResolved: false,
            isOutdated: false,
            comments: [
              {
                id: "c1",
                author: actor("alice"),
                body: "Rename this",
                createdAt: "2026-12-09T10:00:00Z",
                url: null,
              },
            ],
          },
          {
            id: "t2",
            path: "src/done.ts",
            line: 3,
            side: "RIGHT",
            isResolved: true,
            isOutdated: false,
            comments: [
              {
                id: "c2",
                author: actor("bob"),
                body: "Already fixed",
                createdAt: "2026-12-09T10:00:00Z",
                url: null,
              },
            ],
          },
        ] as never,
        comments: [
          {
            id: "g1",
            kind: "issue-comment",
            author: actor("me"),
            body: "Thanks",
            createdAt: "2026-12-09T11:00:00Z",
            url: null,
            path: null,
            reviewState: null,
          },
          {
            id: "g2",
            kind: "issue-comment",
            author: actor("carol"),
            body: "LGTM after the rename",
            createdAt: "2026-12-09T12:00:00Z",
            url: null,
            path: null,
            reviewState: null,
          },
        ],
      },
    });
    expect(prompt).toContain("1. src/login.ts:12\n  - alice: Rename this");
    expect(prompt).not.toContain("Already fixed");
    expect(prompt).toContain("- carol: LGTM after the rename");
    expect(prompt).not.toContain("me: Thanks");
  });
});
