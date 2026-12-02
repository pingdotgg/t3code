import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";
import { sentNoteLinkTarget, threadNoteLinkTarget } from "./noteLinkTargets";

const environmentId = EnvironmentId.make("linked-workspace");
const note: NoteChipRef = {
  environmentId: EnvironmentId.make("composer-workspace"),
  projectId: ProjectId.make("composer-project"),
  tracker: "notes",
  host: "notes.example.test",
  scope: "acme/widgets",
  key: "Release-17",
  title: "Tighten the release checklist",
};
const link: ThreadIssueLink = {
  tracker: IssueTrackerKind.make("notes"),
  host: note.host,
  scope: note.scope,
  key: note.key,
  projectId: ProjectId.make("linked-project"),
  displayKey: "17",
  title: note.title,
  source: "manual",
  linkedAt: "2026-12-01T12:00:00.000Z",
  url: "/notes/Release-17",
};
const expected = {
  environmentId: "linked-workspace",
  projectId: "linked-project",
  key: "Release-17",
};

describe("sentNoteLinkTarget", () => {
  it("uses the supplied environment and matching link's project", () => {
    expect(sentNoteLinkTarget({ environmentId, note, links: [link] })).toStrictEqual(expected);
  });

  it("returns no target for an empty list of links", () => {
    expect(sentNoteLinkTarget({ environmentId, note, links: [] })).toBeUndefined();
  });

  const unrelatedLinks = [
    { ...link, tracker: IssueTrackerKind.make("github"), projectId: ProjectId.make("github") },
    { ...link, host: "other.example.test", projectId: ProjectId.make("different-host") },
    { ...link, scope: "acme/other", projectId: ProjectId.make("different-scope") },
    { ...link, key: "release-17", projectId: ProjectId.make("different-key") },
  ];

  it.each(unrelatedLinks)("ignores the $projectId link", (unrelatedLink) => {
    expect(sentNoteLinkTarget({ environmentId, note, links: [unrelatedLink] })).toBeUndefined();
  });

  it("finds a match after unrelated links", () => {
    expect(
      sentNoteLinkTarget({ environmentId, note, links: [...unrelatedLinks, link] }),
    ).toStrictEqual(expected);
  });

  it("trims the identity and compares host and scope case-insensitively", () => {
    expect(
      sentNoteLinkTarget({
        environmentId,
        note,
        links: [
          { ...link, host: " NOTES.Example.Test ", scope: " Acme/Widgets ", key: " Release-17 " },
        ],
      }),
    ).toStrictEqual(expected);
  });
});

it("takes the selected thread link's project and key", () => {
  expect(threadNoteLinkTarget(environmentId, link)).toStrictEqual(expected);
});
