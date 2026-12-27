import { it, expect } from "vite-plus/test";
import { roomPrompt, evidenceAtSend, auditCitations } from "./researchRoom.ts";

const sources = [
  { title: "Survey p. 2", text: "The sky is clear. Average attendance increased by 13%." },
];
it("checks the original round and distinguishes peer replies from references", () => {
  const prompt = roomPrompt("group", "Compare these", sources, [
    { title: "Peer", text: "Average attendance decreased by 23%." },
  ]);
  const sent = evidenceAtSend(prompt);
  expect(sent).toHaveLength(1);
  const rows = auditCitations(
    "Average attendance increased by 13% [S1]. Average attendance decreased by 23% [S1, S2].",
    sent,
  );
  expect(rows[0]?.issues).toEqual([]);
  expect(rows[1]?.issues).toEqual(["number", "direction"]);
  expect(rows[1]?.passage).toBe("Average attendance increased by 13%.");
  expect(rows[2]?.issues).toEqual(["unknown"]);
  expect(evidenceAtSend(prompt.slice(0, -2))).toEqual([]);
  expect(evidenceAtSend("No data")).toEqual([]);
});
it("keeps a source's own number whichever sources are sent", () => {
  const numbered = [{ title: "B", text: "Attendance rose by 13%.", ref: 7 }];
  const sent = evidenceAtSend(roomPrompt("ask", "Check", numbered, []));
  expect(sent[0]?.ref).toBe(7);
  const rows = auditCitations("Attendance rose by 13% [S7]. Attendance rose by 13% [S1].", sent);
  expect(rows.map((row) => row.issues)).toEqual([[], ["unknown"]]);
});
it("flags misleading quotes and negation and limits review size", () => {
  expect(
    auditCitations('Average attendance did not increase by "half" [S1]', sources)[0]?.issues,
  ).toEqual(expect.arrayContaining(["direction", "quote"]));
  expect(auditCitations("Plants grow faster [S1]", sources)[0]?.issues).toContain("weak");
  expect(auditCitations("[S1] ".repeat(120), sources)).toHaveLength(100);
});
