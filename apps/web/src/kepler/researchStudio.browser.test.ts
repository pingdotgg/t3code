import { it, expect } from "vite-plus/test";
import {
  analysis,
  outlineFrom,
  approvable,
  isApproved,
  decide,
  reviewChecks,
  makeArchive,
  emptyDraft,
  plan,
  type Study,
  type Destination,
} from "./manuscriptWorkflow";
import { parseRecords, publicRequest, examples, type Platform } from "./researchPlatforms";
import { evidenceAtSend } from "@t3tools/client-runtime/research-room";
const draft = {
  ...emptyDraft,
  body: "The result was 7 [S1].",
  sources: [{ id: "s", title: "Study", text: "The result was 7." }],
};
const team = ["a", "b"].map(
  (driver) => ({ key: driver, label: driver, provider: { driver } }) as Destination,
);
it("preserves an outline without paragraphs and recomputes simple CSV summaries", () => {
  expect(outlineFrom("Introduction\nNot a heading.\n## Results\nSample text")).toBe(
    "Introduction\nResults",
  );
  expect(analysis("id,x\na,1\nb,\nc,3")?.columns).toEqual([
    { name: "x", mean: 2, min: 1, max: 3, n: 2, missing: 1 },
  ]);
  expect(analysis("a,b\n1,2,3")).toBeNull();
});
it("requires distinct drivers, identical evidence and completed reports before consolidation", () => {
  expect(plan("Review swarm", draft, [team[0]!, team[0]!])).toEqual([]);
  const jobs = plan("Review swarm", draft, team);
  expect(jobs).toHaveLength(2);
  expect(jobs[0]?.role).not.toEqual(jobs[1]?.role);
  for (const j of jobs) expect(evidenceAtSend(j.prompt)[0]?.text).toBe(draft.sources[0]?.text);
  const rounds = [
    { stage: "review" as const, at: "t", jobs: jobs.map((j) => ({ ...j, id: j.key })) },
  ];
  expect(plan("Review swarm", draft, team, "synthesis", rounds)).toEqual([]);
  expect(
    plan("Review swarm", draft, team, "synthesis", [
      { ...rounds[0]!, jobs: rounds[0]!.jobs.map((j) => ({ ...j, answer: "Objection" })) },
    ])[0]?.prompt,
  ).toContain("Objection");
});
it("accepts reasoned decisions, checks given quotes and signs off one exact text", async () => {
  const study: Study = {
    id: "id",
    at: "t",
    task: "Audit my study",
    draft,
    decisions: [],
    checked: [],
    rounds: [
      {
        stage: "review",
        at: "t",
        jobs: [{ ...plan("Audit my study", draft, team)[0]!, id: "j", answer: "Report" }],
      },
    ],
  };
  const d = {
    review: "j",
    at: "t",
    action: "Resolved",
    source: "s",
    quote: "Wrong passage",
    reason: "Checked",
  };
  expect(decide(study, d)).toBeUndefined();
  expect(decide(study, { ...d, quote: "", reason: " " })).toBeUndefined();
  expect(decide(study, { ...d, quote: "", source: "" })?.decisions).toHaveLength(1);
  const resolved = decide(study, { ...d, quote: "The result was 7." })!;
  expect(approvable(resolved, draft)).toBe(false);
  const checked = { ...resolved, checked: reviewChecks(resolved, draft) };
  expect(approvable(checked, draft)).toBe(true);
  const later = { ...draft, body: "Edited. " + draft.body };
  expect(approvable(checked, later)).toBe(false);
  expect(approvable({ ...checked, checked: reviewChecks(checked, later) }, later)).toBe(true);
  const approved = { ...checked, approval: { by: "Test", at: "t", draft } };
  expect(isApproved(approved, draft)).toBe(true);
  expect(isApproved(approved, later)).toBe(false);
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(
    await (await makeArchive({ ...draft, body: "edited" }, [approved])).arrayBuffer(),
  );
  expect(await zip.file("report.md")?.async("text")).toContain("DRAFT");
  expect(await zip.file("history.json")?.async("text")).toContain("The result was 7.");
  expect(await zip.file("SHA256SUMS")?.async("text")).toContain("sources.json");
});
it("allows fixed public routes and checks versioned records", () => {
  for (const [name, id] of Object.entries(examples))
    expect(publicRequest(name as Platform, id)?.url).toMatch(/^https:/u);
  expect(publicRequest("GitHub", "../x")).toBeUndefined();
  expect(publicRequest("arXiv", "1706.03762v1")?.fallback).toBe("");
  expect(
    parseRecords(
      "arXiv",
      "1706.03762v1",
      "<entry><id>https://arxiv.org/abs/1706.03762v2</id><title>Title</title></entry>",
      "xml",
    ),
  ).toEqual([]);
  const raw = JSON.stringify({
    id: 42,
    metadata: { title: "Example", version: "2" },
    files: [{ key: "data.csv", checksum: "x" }],
  });
  expect(parseRecords("Zenodo", "42", raw, "json")[0]?.files[0]?.checksum).toBe("x");
  expect(parseRecords("Zenodo", "41", raw, "json")).toEqual([]);
});
