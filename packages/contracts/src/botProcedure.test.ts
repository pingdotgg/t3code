import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  buildProcedureRoutinePrompt,
  renderProcedureSkillMarkdown,
  SavedProcedureRecord,
} from "./botProcedure.ts";

const decodeRecord = Schema.decodeUnknownSync(SavedProcedureRecord);
const encodeRecord = Schema.encodeSync(SavedProcedureRecord);

const baseInput = {
  name: "release-checklist",
  description: "Verify a release end to end",
  sourceThreadId: "thread-1",
  inputs: ["version", "channel"],
  criteria: ["All gates pass", "Changelog updated"],
  stepsMarkdown: "1. Run the gates\n2. Update the changelog",
  fixtureSummary: "Release 1.2 verification run",
};

it("schema round-trips a procedure record", () => {
  const record = decodeRecord({
    id: "proc-1",
    botId: "planner",
    projectId: "project-1",
    kind: "skill",
    name: "release-checklist",
    description: "Verify a release end to end",
    sourceThreadId: "thread-1",
    inputs: ["version"],
    criteria: ["All gates pass"],
    stepsMarkdown: "1. Run the gates",
    skillName: "release-checklist",
    status: "saved",
    createdAt: "2026-01-01T00:00:00.000Z",
    undoneAt: null,
  });
  expect(record.kind).toBe("skill");
  expect(encodeRecord(record).status).toBe("saved");
});

it("renderProcedureSkillMarkdown includes frontmatter and all sections", () => {
  const md = renderProcedureSkillMarkdown(baseInput);
  expect(md.startsWith("---\n")).toBe(true);
  expect(md).toContain('name: "release-checklist"');
  expect(md).toContain('description: "Verify a release end to end"');
  expect(md).toContain("## Inputs");
  expect(md).toContain("- version");
  expect(md).toContain("## Steps");
  expect(md).toContain("1. Run the gates");
  expect(md).toContain("## Verification criteria");
  expect(md).toContain("- All gates pass");
  expect(md).toContain("## Reference fixture");
  expect(md).toContain("thread-1");
  expect(md).toContain("Release 1.2 verification run");
});

it("buildProcedureRoutinePrompt includes inputs steps and criteria", () => {
  const prompt = buildProcedureRoutinePrompt(baseInput);
  expect(prompt).toContain("Verify a release end to end");
  expect(prompt).toContain("## Inputs");
  expect(prompt).toContain("- channel");
  expect(prompt).toContain("## Steps");
  expect(prompt).toContain("## Verification criteria");
  expect(prompt).toContain("- Changelog updated");
});
