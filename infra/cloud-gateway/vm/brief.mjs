// What a resumed agent is told: what happened, every step taken this turn, and what is really on this machine and on the remote now.
import fs from "node:fs";
import path from "node:path";
import { git } from "./work.mjs";
import { isCommit, isPush, kindOf, name, subject } from "./rules.mjs";
const LIMIT = 9000; // Claude Code takes at most 10,000 characters here
const clock = (t) => (t ? new Date(t).toISOString().slice(11, 19) : "?"),
  tail = (s, n) => {
    const x = String(s ?? "").trimEnd();
    return x.length > n ? `…${x.slice(-n)}` : x;
  };
const where = (s, cwd) => {
  const f = s.input?.file_path ?? s.input?.notebook_path;
  return f ? path.resolve(cwd, f) : null;
};

/** done | not-done | cannot-tell, judged from the real thing and never from the log. */
export async function check(s, cwd) {
  const cmd = s.tool === "Bash" ? s.input?.command : null,
    text =
      where(s, cwd) && fs.existsSync(where(s, cwd)) ? fs.readFileSync(where(s, cwd), "utf8") : null;
  if (s.tool === "Write")
    return text === s.input.content
      ? ["done", "the file has exactly that content"]
      : ["not-done", text === null ? "the file does not exist" : "the file has other content"];
  if (/^(Edit|MultiEdit)$/.test(s.tool)) {
    const edits = s.input.edits ?? [s.input];
    if (text === null) return ["not-done", "the file does not exist"];
    if (edits.every((e) => e.new_string && text.includes(e.new_string)))
      return ["done", "the new text is in the file"];
    return edits.every((e) => e.old_string && text.includes(e.old_string))
      ? ["not-done", "the old text is still there"]
      : ["cannot-tell", "the file has neither the old nor the new text"];
  }
  if (s.tool === "apply_patch") {
    const blocks = String(s.input?.command ?? "")
      .split(/^\*\*\* (?=(?:Add|Update|Delete) File: )/m)
      .slice(1)
      .map((b) => ({
        how: b.split(" ")[0],
        file: /File: (.*)/.exec(b)[1].trim(),
        add: b
          .split("\n")
          .filter((l) => l[0] === "+")
          .map((l) => l.slice(1)),
        cut: b
          .split("\n")
          .filter((l) => l[0] === "-")
          .map((l) => l.slice(1)),
      }));
    if (!blocks.length) return ["cannot-tell", "the patch could not be read"];
    const has = blocks.map((b) => {
      const f = path.resolve(cwd, b.file),
        t = fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n") : null;
      if (b.how === "Delete") return t === null;
      return (
        t !== null &&
        b.add.every((l) => t.includes(l)) &&
        (b.how === "Add" || b.cut.every((l) => b.add.includes(l) || !t.includes(l)))
      );
    });
    return has.every(Boolean)
      ? ["done", "the files match the patch"]
      : has.some(Boolean)
        ? ["cannot-tell", "some files match the patch and some do not"]
        : ["not-done", "the files do not have the patch"];
  }
  const want = isCommit(cmd) ? subject(cmd) : null,
    log = isCommit(cmd) ? await git(cwd, ["log", "-30", "--format=%ct%x09%s"], {}, true) : null; // yes, no, or null when there is no message to look for
  const committed =
    !want || log === null
      ? null
      : log
          .split("\n")
          .some((l) => Number(l.split("\t")[0]) >= s.at / 1000 - 2 && l.split("\t")[1] === want);
  if (isPush(cmd)) {
    const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], {}, true),
      there = await git(cwd, ["ls-remote", "origin", `refs/heads/${branch}`], {}, true);
    if (there === null) return ["cannot-tell", "the remote did not answer"];
    const sha = there.split(/\s/)[0],
      here = await git(cwd, ["rev-parse", "HEAD"], {}, true);
    if (sha === here && /\bgit commit\b/.test(cmd) && !committed)
      return committed === false
        ? [
            "not-done",
            `there is no such commit here, and the remote is still at ${here.slice(0, 9)}`,
          ]
        : [
            "cannot-tell",
            `the remote is at ${here.slice(0, 9)}, the same as here, but whether that includes this commit is unknown`,
          ]; // "commit && push": equal only means nothing new on either side
    if (sha === here) return ["done", `the remote has ${here.slice(0, 9)}, the same as here`];
    return !sha
      ? ["not-done", "the remote does not have this branch"]
      : (await git(cwd, ["merge-base", "--is-ancestor", sha, "HEAD"], {}, true)) !== null
        ? ["not-done", "the remote is behind this checkout"]
        : ["cannot-tell", `the remote is at ${sha.slice(0, 9)}, which this checkout does not have`];
  }
  if (isCommit(cmd))
    return committed === null
      ? ["cannot-tell", "no message to look for"]
      : committed
        ? ["done", "that commit is in the history here"]
        : ["not-done", "no such commit here"];
  return ["cannot-tell", "nothing on this machine can show it"];
}

export async function brief({ steps, story, cwd, skipped = [] }) {
  const done = [],
    unsure = [],
    lost = [],
    again = []; // again: cut off, and proved not to have happened, so an exact repeat is safe
  for (const s of steps) {
    const kind = kindOf(s.tool, s.input),
      what = name(s.tool, s.input),
      out = tail(s.out, 160).replace(/\s*\n\s*/g, " / "),
      at = clock(s.at);
    if (s.state === "denied") continue;
    if (s.state === "done" || s.state === "failed") {
      const gone =
        kind !== "read" &&
        s.ended > (story.copyAt ?? 0) &&
        (kind === "local" || isCommit(s.input?.command))
          ? await check(s, s.cwd ?? cwd)
          : null;
      if (gone && gone[0] !== "done")
        lost.push(
          `- ${at} ${what}. It finished on the old machine, but its result did not reach this one: ${gone[1]}. Do it again.`,
        );
      else
        done.push({
          kind,
          line: `- ${at} ${what}${s.state === "failed" ? " → FAILED" : ""}${s.exit === null || s.exit === undefined ? "" : ` (exit ${s.exit})`}${out && kind !== "local" ? `: ${out}` : ""}`,
        });
      continue;
    }
    const [verdict, why] = await check(s, s.cwd ?? cwd),
      part = s.out
        ? `\n  Output before it was cut off:\n  ${tail(s.out, 900).split("\n").join("\n  ")}`
        : "";
    if (verdict === "done")
      done.push({
        kind,
        line: `- ${at} ${what}. It was cut off, but it did happen: ${why}.${part}`,
      });
    else if (kind === "read" || verdict === "not-done")
      (again.push(s.id),
        lost.push(
          `- ${at} ${what}. Cut off, and it did not take effect here${kind === "read" ? "" : `: ${why}`}. Safe to do again.${part}`,
        ));
    else
      unsure.push(
        `- ${at} ${what}. Started ${s.lateAt ? `and was stopped at ${clock(s.lateAt)}` : "but no result came back"}, and ${why}.${part}`,
      );
  }
  const state = await reality(cwd),
    reads = done.filter((d) => d.kind === "read").length;
  const make = (keep) => {
    const shown = done.filter((d) => d.kind !== "read" || keep > 20).slice(-keep),
      hidden = done.length - shown.length;
    return [
      `<t3-cloud-recovery>`,
      `The machine you were working on ${story.why ?? "stopped responding"} at about ${clock(story.lostAt)} UTC. You are now on a new machine and this is the same task. This record was made step by step outside the old machine, and the state below was checked just now. Trust it over your memory of the conversation.`,
      story.request ? `\nThe request you were working on:\n${tail(story.request, 1200)}` : "",
      `\nALREADY DONE in this turn, do not repeat (${done.length}${hidden ? `, ${hidden} older or read-only ones not shown` : ""}):\n${shown.map((d) => d.line).join("\n") || "- nothing"}`,
      unsure.length
        ? `\nMAY HAVE HAPPENED. The old machine died in the middle and nothing here can prove it either way. Do not repeat these: T3 Cloud holds an exact repeat until the user agrees. Look for evidence if there is an easy way, but an empty or unclear answer proves nothing. Then do every remaining step that does not depend on them, and at the end tell the user what is uncertain and ask.\n${unsure.join("\n")}`
        : "",
      lost.length
        ? `\nNOT DONE HERE, so do these again if they are still needed:\n${lost.join("\n")}`
        : "",
      `\nWHAT IS ON THIS MACHINE NOW:\n${state}`,
      `- Programs you had started (dev servers, watchers, background jobs) are gone. Installed packages such as node_modules may be missing: check before you use them.${skipped.length ? `\n- Files over 10 MB were not carried over: ${skipped.slice(0, 5).join(", ")}` : ""}`,
      `\nCarry on from exactly this point.\n</t3-cloud-recovery>`,
    ]
      .filter(Boolean)
      .join("\n");
  };
  let text = "";
  for (const keep of [60, 30, 20, 12, 6, 3]) if ((text = make(keep)).length <= LIMIT) break;
  return {
    text: text.length > LIMIT ? `${text.slice(0, LIMIT - 40)}\n…\n</t3-cloud-recovery>` : text,
    done: done.length,
    reads,
    unsure: unsure.length,
    lost: lost.length,
    again,
  };
}
async function reality(cwd) {
  if (!fs.existsSync(path.join(cwd, ".git")))
    return `- Folder ${cwd} holds: ${fs.existsSync(cwd) ? fs.readdirSync(cwd).slice(0, 30).join(", ") || "nothing" : "nothing"}`;
  const g = (...a) => git(cwd, a, {}, true),
    branch = await g("rev-parse", "--abbrev-ref", "HEAD"),
    [head, log, status, remote] = await Promise.all([
      g("rev-parse", "--short", "HEAD"),
      g("log", "-5", "--format=%h %s"),
      g("status", "--short"),
      g("ls-remote", "origin", `refs/heads/${branch}`),
    ]);
  const there = remote?.slice(0, 9),
    same = remote && remote.split(/\s/)[0] === (await g("rev-parse", "HEAD")),
    files = (status ?? "").split("\n").filter(Boolean);
  return [
    `- Folder ${cwd}, branch ${branch}, at commit ${head}`,
    `- Last commits: ${(log ?? "").split("\n").join(" | ")}`,
    `- On the remote, ${branch} is ${remote === null ? "unknown (it did not answer)" : !remote ? "not there yet" : same ? `at the same commit` : `at ${there}, different from here`}`,
    `- Uncommitted files: ${files.length ? `${files.slice(0, 25).join(", ")}${files.length > 25 ? ` and ${files.length - 25} more` : ""}` : "none"}`,
  ].join("\n");
}
