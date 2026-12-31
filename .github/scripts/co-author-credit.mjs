// GitHub reads Co-authored-by lines only in the last paragraph of a commit message, and the squash
// commit credits only the people it read. Fails when a pull request names someone it would drop.
import * as NodeChildProcess from "node:child_process";

import { removeAgentCredits } from "../../packages/source-control-core/src/server/mergeMessage.ts";

function readCommits() {
  const { GITHUB_REPOSITORY, BASE_REF, HEAD_SHA } = process.env;
  // The endpoint that lists a pull request's commits stops at 250.
  const path = `repos/${GITHUB_REPOSITORY}/compare/${BASE_REF}...${HEAD_SHA}?per_page=100`;
  const fields = ".commits[] | {sha, email: .commit.author.email, message: .commit.message}";
  for (let attempt = 1; ; attempt += 1) {
    try {
      const output = NodeChildProcess.execFileSync(
        "gh",
        ["api", "--paginate", path, "--jq", fields],
        {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      return output.split("\n").filter(Boolean).map(JSON.parse);
    } catch (error) {
      if (attempt === 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
    }
  }
}

const credited = new Set();
const misplaced = [];
for (const { sha, email: author, message } of readCommits()) {
  credited.add(author.toLowerCase());
  const lines = message.trimEnd().split("\n");
  const lastParagraph = lines.findLastIndex((line) => line.trim() === "") + 1;
  let fence;
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    const [, marker, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine.trimEnd()) ?? [];
    if (marker !== undefined) {
      if (fence === undefined) {
        if (marker[0] === "~" || !info.includes("`")) fence = { marker, start: misplaced.length };
      } else if (info === "" && marker.startsWith(fence.marker)) {
        // Lines in a closed code block are examples. A block left open must not hide real ones.
        misplaced.length = fence.start;
        fence = undefined;
      }
      continue;
    }
    const email = /^co-authored-by:.*<([^<>]+)>$/i.exec(line)?.[1].toLowerCase();
    if (email === undefined) continue;
    if (index >= lastParagraph) credited.add(email);
    else if (!/^(?: {4}|\t)/.test(rawLine) && removeAgentCredits(line) !== "")
      misplaced.push({ sha, email, line });
  }
}

const lost = misplaced.filter(({ email }) => !credited.has(email));
for (const { sha, line } of lost) {
  console.log(`::error::GitHub ignores "${line}" in ${sha.slice(0, 8)}.`);
}
if (lost.length > 0) {
  console.log(
    "Put all Co-authored-by lines together, with no blank line between them and nothing after them. " +
      "Amend the commit, or name the person that way in a new commit on this branch.",
  );
  process.exit(1);
}
console.log("GitHub will credit every co-author.");
