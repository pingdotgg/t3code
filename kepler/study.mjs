import * as NodeCrypto from "node:crypto";

export const digest = (value) => NodeCrypto.createHash("sha256").update(value).digest("hex");
export class Invalid extends Error {}
export function check(ok, message) {
  if (!ok) throw new Invalid(message);
}
function field(value, max, label) {
  check(
    typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0"),
    `${label} must contain 1–${max} characters.`,
  );
  return value.trim();
}

// Intentionally narrow CSV dialect. Never guess missing outcomes or silently drop a pair.
export function recount(csv) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  check(header === "id,initialError,finalError", "Expected the header id,initialError,finalError.");
  check(lines.length > 0 && lines.length <= 1000, "Provide 1–1,000 paired cases.");
  const seen = new Set();
  const groups = { fixed: [], introduced: [], persistent: [], correct: [] };
  lines.forEach((line, i) => {
    const parts = line.split(",");
    const [id, a, b] = parts;
    check(
      parts.length === 3 &&
        /^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(id) &&
        /^[01]$/.test(a) &&
        /^[01]$/.test(b),
      `Row ${i + 2} needs an ID and two 0/1 flags.`,
    );
    check(!seen.has(id), `Repeated case ID at row ${i + 2}.`);
    seen.add(id);
    groups[{ 10: "fixed", "01": "introduced", 11: "persistent", "00": "correct" }[a + b]].push(id);
  });
  const before = groups.fixed.length + groups.persistent.length;
  const after = groups.introduced.length + groups.persistent.length;
  const pct = (n) => (before ? Number(((100 * n) / before).toFixed(2)) : null);
  const reduction = pct(before - after);
  const change =
    before === 0
      ? "Relative change is undefined because there were no initial errors."
      : before === after
        ? "The total was unchanged."
        : `This is a ${Math.abs(reduction)}% relative ${after > before ? "increase" : "decrease"}.`;
  return {
    groups,
    before,
    after,
    n: lines.length,
    reduction,
    corrected: pct(groups.fixed.length),
    sentence: `Across ${lines.length} paired cases, the error count went from ${before} to ${after}. ${change} Review corrected ${groups.fixed.length} and introduced ${groups.introduced.length} errors.`,
  };
}

export function source(input) {
  check(["paired", "text"].includes(input?.kind), "Select a source type.");
  const text = field(input.text, 40000, "Source");
  return {
    kind: input.kind,
    text,
    sha256: digest(text),
    counts: input.kind === "paired" ? recount(text) : null,
  };
}

export function create(input, sample = false) {
  const data = source(input);
  const study = {
    id: NodeCrypto.randomUUID(),
    title: field(input.title, 120, "Title"),
    question: field(input.question, 2000, "Question"),
    sample,
    version: 1,
    sources: [data],
    draft: "",
    draftSource: null,
    decisions: [],
    runs: [],
  };
  if (sample)
    study.runs.push({
      id: "example",
      mode: "Compare",
      revision: 1,
      status: "simulated",
      results: [
        {
          role: "Analyst",
          claim: "The second review reduced errors by 75%.",
          quote: "",
          limitation: "This counts six corrections, but ignores the new errors.",
        },
        {
          role: "Critic",
          claim: "Total errors fell by 50%. Two new errors offset two of the corrections.",
          quote: "C19,0,1",
          limitation: "This small synthetic sample only illustrates a counting error.",
        },
      ],
    });
  return study;
}
export function edit(study, input) {
  const revision = study.sources.length;
  if (input.action === "revise") {
    const current = study.sources.at(-1);
    const next = source({ kind: current.kind, text: input.text });
    check(next.sha256 !== current.sha256, "The source has not changed.");
    study.sources.push(next);
  } else {
    check(["draft", "hold"].includes(input.action), "Unknown edit.");
    const saved = input.action === "draft";
    const text = saved ? field(input.text, 20000, "Draft") : "";
    if (saved) {
      study.draft = text;
      study.draftSource = revision;
    }
    study.decisions.push({ revision, action: input.action, text, at: new Date().toISOString() });
  }
}
export function plan(study, input) {
  const mode = input.mode;
  check(["Ask", "Compare", "Split"].includes(mode), "Invalid task mode.");
  check(
    Array.isArray(input.routes) && input.routes.length === (mode === "Ask" ? 1 : 2),
    "Check the number of agents.",
  );
  const routes = input.routes.map((route, i) => {
    const instanceId = field(route?.instanceId, 64, "Provider instance");
    const model = field(route.model, 128, "Model");
    check(
      /^[A-Za-z][A-Za-z0-9_-]*$/.test(instanceId) && /^[\w][\w.:/-]*$/.test(model),
      "Use valid provider and model IDs.",
    );
    const role =
      mode === "Ask"
        ? "Reader"
        : mode === "Compare"
          ? ["Reader A", "Reader B"][i]
          : ["Analyst", "Critic"][i];
    return { instanceId, model, role };
  });
  return {
    id: NodeCrypto.randomUUID(),
    mode,
    routes,
    revision: study.sources.length,
    status: "starting",
    at: new Date().toISOString(),
  };
}

// Render externally supplied text literally, including embedded HTML and remote image links.
const literal = (text) =>
  text?.replace(/[\\!&<>*_\x60[\]#|~]/g, "\\$&").replace(/\r\n?|\n/g, "  \n");
export function report(study) {
  const last = study.sources.at(-1);
  const draft =
    study.draftSource && study.draftSource !== study.sources.length
      ? "Earlier draft · evidence changed"
      : "Working draft";
  return [
    "# " + literal(study.title),
    literal(study.question),
    "## " + draft + (study.draftSource ? " · v" + study.draftSource : ""),
    study.decisions.at(-1)?.action === "hold"
      ? "Review is on hold for v" + study.decisions.at(-1).revision + "."
      : "",
    literal(study.draft) || "No draft saved.",
    "## Evidence",
    `Revision ${study.sources.length} · SHA-256 ${last.sha256}`,
    last.counts?.sentence,
    study.sample ? "Started from the synthetic example." : "",
    ...study.runs.flatMap((r) => [
      `## ${r.mode} · ${r.status} · source v${r.revision}`,
      ...(r.results || []).flatMap((x) => [
        `### ${x.role}`,
        literal(x.error || x.claim),
        x.quote?.trim()
          ? (study.sources[r.revision - 1].text.includes(x.quote.trim())
              ? "Exact text located · "
              : "Quote missing from source · ") + literal(x.quote)
          : !x.error && "No source quote.",
        literal(x.limitation),
      ]),
    ]),
    "Draft only. Check all source support and limitations before use.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
