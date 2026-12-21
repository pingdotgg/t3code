import { type IssueDetail, IssueListEntry } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeEntry = Schema.decodeUnknownSync(Schema.toCodecJson(IssueListEntry));

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

/** A GitHub issue of `proj-1` as the list carries it; `overrides` replace fields. */
export const issue = (
  overrides: Partial<typeof IssueListEntry.Encoded> & { readonly key: string },
) =>
  decodeEntry({
    projectId: "proj-1",
    projectTitle: "codething-mvp",
    tracker: "github",
    host: "github.com",
    scope: "pingdotgg/t3code",
    displayKey: `#${overrides.key}`,
    title: "Issue",
    url: `https://github.com/pingdotgg/t3code/issues/${overrides.key}`,
    author: actor("julius"),
    state: { category: "open", name: "Open" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...overrides,
  });

export const ISSUES = [
  issue({
    key: "98",
    title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
    assignees: [actor("julius")],
    labels: [{ name: "ui", color: "0e8a16", description: null }],
  }),
];

/** The detail page's issue for a list entry, which anyone may edit; `overrides` replace fields. */
export const issueDetail = (
  entry: IssueListEntry,
  overrides: Partial<IssueDetail> = {},
): IssueDetail => ({
  ...entry,
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: true,
    templates: true,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [
    { category: "open", name: "Open" },
    { category: "closed", name: "Closed", closeReason: "completed" },
    { category: "closed", name: "Closed as not planned", closeReason: "not planned" },
  ],
  viewer: "julius",
  body: "",
  reactions: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
  ...overrides,
});
