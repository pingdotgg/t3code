import {
  PipelineStepId,
  ProviderInstanceId,
  type ModelSelection,
  type PipelineStep,
  type RuntimeMode,
} from "@t3tools/contracts";

/** A starter step has no runtime mode: each server seeds the one its owner configured. */
type PipelineStarterStep = Omit<PipelineStep, "runtimeMode">;

/** A pipeline shipped with T3 Code. Servers seed each one once; editors offer them as templates. */
export interface PipelineStarter {
  /** Stable forever: seeding records it so a deleted starter never comes back on its own. */
  readonly key: string;
  readonly name: string;
  /** One line shown next to the name when offering the starter as a template. */
  readonly description: string;
  readonly steps: ReadonlyArray<PipelineStarterStep>;
  /** Seeded only: an upgrade replaces the steps and leaves these as the user set them. */
  readonly promptOptional?: boolean;
  readonly defaultPrompt?: string;
  /**
   * `pipelineStarterFingerprint` of each step list this starter shipped with before. A saved copy
   * that still matches one was never edited, so the server upgrades it to the current steps.
   */
  readonly previousFingerprints?: ReadonlyArray<string>;
}

/** JSON with object keys sorted, so equal values always serialize the same. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    // `filter` already copies; Hermes has no `toSorted`.
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

/** cyrb53: a small, stable, non-cryptographic hash; collisions only cost a missed upgrade. */
const hash53 = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

/** Identifies a step list regardless of runtime mode, which each server sets for itself. */
export function pipelineStarterFingerprint(
  steps: ReadonlyArray<PipelineStarterStep | PipelineStep>,
): string {
  return hash53(
    canonicalJson(
      steps.map((step) => {
        const { runtimeMode: _runtimeMode, ...rest } = step as PipelineStep;
        return rest;
      }),
    ),
  );
}

const claude = (model: string, effort: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model,
  options: [{ id: "effort", value: effort }],
});

const GIT_AND_TRACKING = `Git and tracking:
- Work on a feature branch, never the default branch. Create one if needed.
- Commit each logical change with a clear message and push it.
- Keep exactly one pull request for this work: open it as a draft if none exists, otherwise update it and keep its description current.
- If the work belongs to a ticket (Linear, GitHub issue, …) and you have tools for it, update its status at real milestones only.
- No status spam: no comments that only say you started or are still working.
- If you lack access for any of this, skip it and say so at the end.`;

const BUILDS_ON = `What this step builds on:
- Before you start, check that the work this step needs is really there: the earlier steps' results, the branch or pull request this work stacks on, and any other ticket's work the requirements depend on.
- If something is missing, unfinished or different from what the requirements assume, ask me how to proceed with your question tool and wait. Offer concrete options, for example: wait until I say it is ready (then check again), build on another base you name, do only the parts that do not depend on it, or stop here.`;

const CLEANUP = `Cleanup:
- Before you hand off, stop and remove everything you or your subagents started that no later step needs: dev servers and other processes (by the PID you recorded, after checking it is still that process; never by matching a name), Docker containers, volumes and networks, temporary databases and seeded data, extra checkouts or worktrees, browser or preview tabs, and scratch files.
- Never touch what you did not start, or the workspace this pipeline runs in.
- In your result, list what you cleaned up and anything you could not.`;

const step = (
  input: Omit<PipelineStarterStep, "id" | "skills" | "pauseBefore"> & {
    readonly id: string;
    readonly pauseBefore?: boolean;
  },
): PipelineStarterStep => ({
  ...input,
  id: PipelineStepId.make(input.id),
  skills: [],
  pauseBefore: input.pauseBefore ?? false,
});

export const FEATURE_DELIVERY_PIPELINE: PipelineStarter = {
  key: "feature-delivery",
  name: "Feature delivery",
  description: "Refine → Implement → QA → Review → Guide → Merge",
  // Earlier step lists, so unedited copies of them upgrade to these steps.
  previousFingerprints: [
    "dahrmvu2g",
    "113oj2n9s8j",
    "1tjm54v9ael",
    "1ja7h1u1f3b",
    "yjcq182r3n",
    "29ivh7t9mwk",
    "29vn25aijod",
    "p2bra1h15t",
  ],
  steps: [
    step({
      id: "requirements",
      name: "Refine requirements",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `You are the first step of a delivery pipeline. Later steps (implementation, QA, review) only see what you write, so make the requirements unambiguous.

Request:
{{input}}

1. Read the relevant code, docs and repo instructions (AGENTS.md, CLAUDE.md, CONTRIBUTING) to understand the context.
2. Find gaps, ambiguities and conflicting assumptions. If only I can decide something, ask with your question tool and wait for my answer. Never end your turn with open questions. Decide reasonable defaults yourself and state them.
3. Check that what this work builds on exists: the branch or pull request it stacks on, and other tickets' work it needs. If something is missing or not finished, ask me how to proceed (wait for it, build on another base, or narrow the scope) instead of only noting it, and record my answer in the decisions.
4. Do not change any files.

Finish with the refined requirements: goal, scope and non-goals, what the work builds on (base branch or pull request, and other work it depends on), user-visible behaviour, acceptance criteria as a checklist, affected areas and surfaces, risks, and the decisions made (including my answers). Add a "Post-merge checks" section: the dev or staging environment where the merged change can be checked, if the repo or project names one, and what to check there. Write "none" if there is no such environment. Do not plan releases, version bumps, production deploys, migrations or other rollout work for the pipeline: list any that are needed under "Left for me".`,
    }),
    step({
      id: "implement",
      name: "Implement",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      pauseBefore: true,
      promptTemplate: `Implement these requirements:

{{steps.requirements.output}}

Original request, for context:
{{input}}

- Follow the repo's own instructions (AGENTS.md, CLAUDE.md, CONTRIBUTING) and match the surrounding code.
- Add or update focused tests for behaviour that can break. Run the repo's format, lint, typecheck and relevant tests before you finish.
- If a check or hook hangs or fails for reasons outside this change, ask me how to proceed instead of leaving the work uncommitted.

${BUILDS_ON}

${GIT_AND_TRACKING}

${CLEANUP}

Finish with: what you built, the areas you changed, how to run and try it, test results, the branch and PR link, post-merge checks you discovered or changes to the requirements' list, and anything left open.`,
    }),
    step({
      id: "qa-prep",
      name: "Prepare QA",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      promptTemplate: `Prepare a hands-on QA run for this change.

Requirements:
{{steps.requirements.output}}

Implementation summary:
{{steps.implement.output}}

1. Read the branch's diff against its base. List every changed screen, route, dialog, command, API and setting, plus everything that reuses changed code.
2. Get the app running for a real test the way the repo documents it, isolated from production and personal data. Start long-running processes detached so they survive the end of your turn. Record their PIDs, ports, URLs and how to log in or pair, and every other resource the environment uses (containers, volumes, networks, databases, temp folders), each with the exact commands that stop and remove it.
3. Write a full QA plan: one numbered task per check, grouped by area. Each task says where to go (exact URL, route or screen), the steps, the expected result and what to screenshot. Cover the happy path, edge cases, errors, empty and loading states, reverse paths (undo, close, cancel), permissions, narrow and mobile widths, light and dark theme, and regressions in neighbouring features.

${BUILDS_ON}

${CLEANUP}
- Exception: leave the QA environment running for the next step.

Do not change code. Finish with the environment details (URLs, PIDs, where credentials come from, every resource and how to stop and remove it), then the complete QA plan.`,
    }),
    step({
      id: "qa",
      name: "QA",
      modelSelection: claude("claude-sonnet-5-5", "high"),
      promptTemplate: `Execute this QA plan against the running app and fix what you find.

Environment and QA plan:
{{previous.output}}

Requirements:
{{steps.requirements.output}}

- Work through every task. Split independent areas across subagents when you can, each with its own tasks.
- Drive the app with the browser or preview tools you have. Screenshot every checked state and save the screenshots in a \`.t3/tmp/\` folder in the worktree root (if \`git check-ignore .t3/tmp\` does not report it ignored, add \`.t3/tmp/\` to the repository's \`.gitignore\` first; never commit the folder's contents), named by task number.
- Inspect everything visually too: spacing, alignment, overflow, contrast, dark mode, responsive layouts, and whether new UI matches the rest of the app's components, wording and patterns.
- When something fails, find the root cause, fix it, add a regression test where it makes sense, and re-run the affected tasks.
- If the environment from the plan is not running, start it yourself.

${BUILDS_ON}

${GIT_AND_TRACKING}

${CLEANUP}
- This includes the whole QA environment the plan lists, even though an earlier step started it. Keep the screenshot folder: the guide step uses it.

Finish with a QA report: a table of tasks marked pass, fixed or open; each issue found and what you changed; the screenshot folder; what you cleaned up and anything still running; remaining risks.`,
    }),
    step({
      id: "review",
      name: "Review",
      modelSelection: claude("claude-opus-5-5", "high"),
      promptTemplate: `You coordinate the code review of this change.

Requirements:
{{steps.requirements.output}}

Implementation:
{{steps.implement.output}}

QA report:
{{steps.qa.output}}

Launch several reviewer subagents in parallel (Claude Opus 5.5 with high effort where your tools let you choose), each reviewing the full diff against the base branch from one perspective: correctness and edge cases; requirements coverage; architecture and maintainability (duplication, fit with existing patterns); security and data safety; performance; tests; UX consistency. Give each the requirements and ask for concrete findings with file and line.

Verify every finding yourself and drop false positives. Fix the confirmed ones (or delegate the fixes), keep tests green, and re-review risky fixes.

${BUILDS_ON}

${GIT_AND_TRACKING}
- When the review is done and nothing important is open, mark the pull request ready for review.

${CLEANUP}

Finish with: confirmed findings and how each was resolved, rejected findings and why, post-merge checks you discovered or changes to the earlier list, and anything that still needs a human decision.`,
    }),
    step({
      id: "guide",
      name: "Visual review guide",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      promptTemplate: `Prepare a visual review guide for me, as if a coworker walks me through this change at their desk.

Requirements:
{{steps.requirements.output}}

QA report, with screenshot locations:
{{steps.qa.output}}

Review results:
{{steps.review.output}}

- Focus on what I can see: before and after screenshots (reuse the QA screenshots, take new ones where needed), simple diagrams of flows and how the pieces connect, and short, plain sentences. Keep the information density low: one idea per section.
- Show code only when it is essential to understand a decision, and keep it to a few lines.
- Order it as a walkthrough: what changed and why, each user-visible change, how it works behind the scenes, what QA and review found, and what I should look at or decide. In that last section keep apart (a) what the Merge & follow-through step will do once I start it (approve the pull request as me, merge it, get its checks green, and check the change in the dev environment if one is known) and (b) what stays with me, including any release, production deploy or other rollout.
- Make it one self-contained HTML page with the images embedded, saved in the same gitignored \`.t3/tmp/\` folder in the worktree root (never elsewhere on disk). Show it with your HTML preview tool if you have one, and link the pull request.
- If you need the app running for new screenshots, start it isolated as the QA plan describes.

${BUILDS_ON}

${CLEANUP}

Do not change code. Finish with the path to the guide and a three-line summary.`,
    }),
    step({
      id: "merge",
      name: "Merge & follow-through",
      modelSelection: claude("claude-sonnet-5-5", "high"),
      pauseBefore: true,
      promptTemplate: `Merge this change and make sure it landed cleanly. My starting this step is my approval of the pull request and my go-ahead to merge it, nothing more: releasing and deploying stay with me unless I say otherwise when you ask in step 5. I reviewed the change through this pipeline's review guide; I just have not recorded that approval on the code host yet.

Requirements:
{{steps.requirements.output}}

Implementation:
{{steps.implement.output}}

Review results:
{{steps.review.output}}

Review guide:
{{steps.guide.output}}

QA environment, if the pipeline prepared one:
{{steps.qa-prep.output}}

QA report, if the pipeline had one:
{{steps.qa.output}}

Before anything else, sweep up what earlier steps left behind, since nothing runs after this step: check every process, container, volume, network, temporary database, extra worktree and preview tab the QA environment and the step results above list, and stop and remove what is still there. Delete the QA screenshot folder; the review guide embeds its images, so keep the guide. Follow the cleanup rules below.

1. Find this run's pull request, the one the implementation linked; if you cannot tell which, ask me. If it is already merged, skip to step 5.
2. Make it mergeable: bring it up to date with its base the way the repo does it and resolve conflicts, fix CI failures this change caused, and address new review comments within the pull request's scope. Push only to the pull request's own branch. Fix causes in code: never skip, delete or weaken tests, checks or CI configuration to get green. If a check fails for a reason outside this change, ask me.
3. Record my approval: approve the pull request on the code host as me, with the credentials its CLI or API is signed in with (for example \`gh pr review --approve\` or \`glab mr approve\`), unless I already approved it. If the host refuses because I authored it or am not allowed to approve, say so. Unless I explicitly ask you to, do not work around that refusal and do not bypass branch protection, required checks or approvals from other people: no force-merge, no admin merge, no dismissing reviews, no changes to branch protection or repository settings. Starting this step or approving the pull request is not such a request; it has to name the bypass. When you need a decision from me, or an approval from someone else that nobody has asked for yet, ask me with your question tool and wait.
4. When checks or requested reviews are still pending, watch the pull request, end your turn without handing off, and continue when you are woken; without a watch tool, ask me to tell you when they are done. Do not sleep or poll. Merge it yourself with the repo's usual method, as the repo documents it or the pull request settings allow, and record the merge commit. If the base branch uses a merge queue, enqueueing is the merge: keep the watch on and end your turn, and T3 Code wakes you when the pull request merges, whoever or whatever merged it. \`gh pr view\` cannot show queue state; read it with \`gh api graphql\` on \`PullRequest.mergeQueueEntry\` (state, position). If a wake brings other news while the pull request is still open and has no queue entry, the queue ejected it: handle that like a failed check.
5. Stop at the merge: never cut, tag or publish a release, bump versions, write a changelog entry for a release, deploy, run migrations, or change flags, schedules or configuration on your own, even when earlier steps, the repo's docs or a release workflow suggest it. If the change needs a deploy or other rollout, ask me exactly once with your question tool whether you should also deploy it, and if so how. Offer "No" as the first, default option and a free-text "Yes, like this:" as the only other; do not propose a deploy plan. Unless I answer yes and say how, list what the change still needs under "Left for me". If I do, do only what my answer describes.
6. Check the base branch's checks on the merge commit. If one fails because of this change, ask me before you open a fix-forward pull request or revert. If they are still running and you have no tool that waits for them, report them as pending; do not sleep or poll.
7. If a dev or staging environment is known, from the requirements' "Post-merge checks" or the repo's or project's docs, check the change there once it runs the merged code: hit the route, read logs or status, or run the smoke check the plan names. Only look; do not deploy to it or change its data. If it does not run the merged code yet and you have no tool that waits for it, report the check as not done yet. With no known dev environment, skip this.
8. If the work belongs to a ticket and you have tools for it, move it to its done state. No status spam: no comments that only say you started or are still working.

${BUILDS_ON}

${CLEANUP}

Finish with a summary: the pull request URL and merge commit; the base branch's checks on it (passed, failed or pending); the dev environment check (passed, failed, not done yet, or no dev environment known); the ticket state; and "Left for me": releases, deploys and anything else the change still needs.`,
    }),
  ],
};

export const PR_VISUAL_REVIEW_PIPELINE: PipelineStarter = {
  key: "pr-visual-review",
  name: "PR visual review",
  description: "Understand → Capture → Guide",
  // Earlier step lists, so unedited copies of them upgrade to these steps.
  previousFingerprints: ["803581ncl2"],
  steps: [
    step({
      id: "understand",
      name: "Understand the change",
      modelSelection: claude("claude-opus-5-5", "medium"),
      compactAfterHandoff: true,
      promptTemplate: `You are the first step of a review pipeline. Someone else wrote this work and I review it. Later steps only see what you write.

What to review (a pull request link or number, a branch, or a description):
{{input}}

1. Find the work: the pull request, its description, comments, linked ticket, base branch and head commit. If you cannot tell which work I mean, ask me with your question tool and wait.
2. Check out the head commit in this checkout so later steps can run it. Do not commit, push or change files.
3. Read the full diff against its base, plus the code and docs it touches, and the repo's instructions (AGENTS.md, CLAUDE.md, CONTRIBUTING).
4. Read it critically: does it do what the description says, what is surprising, risky or missing, and what is not covered by tests.

This pipeline only prepares a review for me. Never comment on, approve, request changes on, merge or edit the pull request, the ticket or CI.

Finish with: pull request link, base branch and head commit, the author's intent in their own words, what changed grouped by area, every user-visible change with where to see it (URL, route, screen, command, setting), what stayed internal, open questions for the author, and risks or concerns with file and line.`,
    }),
    step({
      id: "capture",
      name: "Capture before and after",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      compactAfterHandoff: true,
      promptTemplate: `Capture what this change looks like, before and after.

Change summary:
{{steps.understand.output}}

1. Run the app the way the repo documents it, isolated from production and personal data. Start long-running processes detached and record their PIDs and ports.
2. For every user-visible change, take a screenshot on the head commit and the same view on the base commit. Cover the main path, plus empty, error and narrow or mobile states where the change affects them, and dark mode if the app has one. Record a short video for motion or timing.
3. Save every capture in a \`.t3/tmp/\` folder in the worktree root (if \`git check-ignore .t3/tmp\` does not report it ignored, add \`.t3/tmp/\` to the repository's \`.gitignore\` first; never commit the folder's contents), named by change and before/after.
4. If something cannot be shown visually (backend, data, CI), capture the closest evidence instead: a log, a response, a test run.
5. Note anything that looks broken or off: spacing, overflow, contrast, wording, inconsistency with the rest of the app. Do not fix it.
6. Stop the processes you started, then check out the head commit again.

Do not change code, commit or push, and never comment on or edit the pull request.

Finish with: the capture folder, a list of captures (file, what it shows, before or after), what you could not capture and why, and the visual issues you noticed.`,
    }),
    step({
      id: "guide",
      name: "Visual review guide",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      compactAfterHandoff: true,
      promptTemplate: `Prepare a visual review guide for me, as if the author walks me through their change at their desk.

Change summary:
{{steps.understand.output}}

Captures:
{{steps.capture.output}}

- Focus on what I can see: before and after screenshots side by side, simple diagrams of flows and how the pieces connect, and short, plain sentences. Keep the information density low: one idea per section.
- Show code only when it is essential to understand a decision, and keep it to a few lines.
- Order it as a walkthrough: what changed and why, each user-visible change, how it works behind the scenes, and what I should look at closely. End with the open questions for the author and the concerns found, each with file and line, so I can turn them into review comments myself.
- Make it one self-contained HTML page with the images embedded, saved in the same gitignored \`.t3/tmp/\` folder in the worktree root (never elsewhere on disk). Show it with your HTML preview tool if you have one, and link the pull request.

Do not change code, and never comment on, approve or edit the pull request.

Finish with the path to the guide and a three-line summary.`,
    }),
  ],
};

const BACKLOG_TRIAGE_PIPELINE: PipelineStarter = {
  key: "backlog-triage",
  name: "Backlog triage",
  description: "Triage → Refine with me → Launch delivery",
  promptOptional: true,
  defaultPrompt: "all",
  steps: [
    step({
      id: "triage",
      name: "Triage",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `You are the first step of a backlog triage pipeline. The next step refines tickets with me one at a time and sees only what you write. Do not change tickets, code or files.

Scope and current focus (a team or project, optionally a milestone, cycle or label to focus on; "all" means everything I can see):
{{input}}

Use whatever issue tracker tools you have (MCP servers, T3 issue tools, a forge CLI). Never assume a tracker, team, state, milestone or label name: look them up.

1. Collect: find who I am in the tracker, and the workflow states whose type or meaning is triage, backlog or todo (not started). Fetch every open ticket in those states that is unassigned or assigned to me, within the scope. Page until there are no more results.
2. Filter: skip tickets that are out of scope for this pass. If the input names a current focus, skip what lies outside it. Otherwise infer it from the tracker: for example, tickets in later milestones or cycles, or labelled or described as deferred. State the rule you applied, and list each skipped ticket in one line with the reason.
3. Check relevance in parallel: for each repository involved, find its default branch from git (for example \`git symbolic-ref refs/remotes/origin/HEAD\`), fetch it, since local checkouts can be stale, and read code from it (for example \`git show origin/<branch>:<path>\`) without switching this checkout. Split the candidates into a few batches and give each to a read-only subagent. For each ticket it reads the full ticket, its comments and the state of related tickets, checks the code, and checks for conflicts with decisions in other tickets and docs. It returns: a verdict (STILL RELEVANT / PARTLY DONE / OBSOLETE / CONFLICTS / BLOCKED), evidence (file:line, ticket IDs), a one-line explanation a newcomer understands, a value estimate, the decision still open for me, and the repository the code lives in.
4. Rank: pick the 10 most valuable tickets that are still worth doing.

Finish with:
- One compact table of the top 10: ticket ID, milestone or cycle (or "none"), one-line explanation, state.
- The obvious close candidates, listed separately with their evidence and whether the work shipped, without discussing them.
- Per top ticket: verdict, evidence, value, open decision, assignee, related and blocking tickets (with their merge or pull requests), and the repository its code lives in.
- The tracker and tools you used, my identity there, the names of its done and canceled states, and the scope rule from step 2.`,
    }),
    step({
      id: "refine",
      name: "Refine with me",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `Refine these triaged tickets with me, one at a time.

Triage results:
{{steps.triage.output}}

1. Go through the top tickets in rank order. Ask about each with your question tool, one ticket per question:
   - Start with the ticket ID and its milestone or cycle (or "none").
   - Explain it in at most three short, plain sentences, with no code identifiers.
   - Offer 2–3 options with the recommended one first, plus "Not now".
   - Assign the ticket to me when you ask about it.
2. Act on my answer:
   - "Not now": unassign me.
   - Cancel or close: keep me assigned, set the state, and comment the reason.
   - Otherwise: comment "Refined with <my name> (<today's date>)" with the decision and the evidence, and make the edits we agreed (state, milestone or cycle, due date, parent or related links).
3. Offer all close candidates in one batch question. Close each one I confirm with a comment giving the reason and keep me assigned. Use the done state instead of canceled when the work actually shipped.
4. Do not file new tickets: propose follow-ups to me instead.
5. If you have a memory tool, save a short project memory: the decisions and the closed tickets.

Finish with, per refined ticket: ID, title, milestone or cycle, decision, the points decided (to pass on as "Decided, do not ask"), edits made, blockers with their merge or pull request links, and the repository its code lives in. Then list the closed, deferred and "Not now" tickets, and the follow-ups I accepted.`,
    }),
    step({
      id: "launch",
      name: "Launch delivery",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      pauseBefore: true,
      promptTemplate: `Start delivery pipelines for the refined tickets I want built now.

Refined tickets:
{{steps.refine.output}}

1. List my pipelines with \`list_pipelines\` and pick the one meant for delivering a change; if none fits or several do, ask me. Ask me with your question tool which tickets to deliver now. Propose groups of related tickets that should share one merge or pull request, and let me confirm them.
2. Preflight every group before you start it:
   - Project: find the project in the app's project list whose repository holds the tickets' code, and pass its projectId explicitly. Never take it from this run, this chat or other runs. If none or several match, ask me.
   - Blockers: check that each blocking merge or pull request is really merged, with the forge's CLI or API (find which from the repository's remote; if there is none, ask me). A tracker state does not count. If one is not merged, ask me.
   - Brief: the tickets' text plus every refinement decision under "Decided, do not ask". It must never contradict a ticket; if it would, ask me.
   - The brief also says: never push to a colleague's branch, make a new branch, credit them and link from their merge or pull request; propose follow-up tickets to me instead of filing them; poll anything you wait on in the background instead of ending a turn to wait for a message.
3. Start each group with \`start_pipeline\`, \`worktree: true\` and the group's projectId. For a group of one ticket, pass it as \`issue\` and the brief as \`prompt\`. Do not wait for the runs to finish.
4. If you have a memory tool, add the launched runs to the project memory.

Finish with a table: group, tickets, project, run link. Then list what you did not start and why.`,
    }),
  ],
};

const PLAIN_TALK = `How to talk to me: I may not know this codebase, or much about programming. Whenever you write to me (questions, options, summaries, your final output), explain it like I'm five: short, plain sentences and everyday words. If you can't avoid a technical term, explain it in a few words the first time you use it. Never assume I know what a file, folder, tool or command is for: say what it does in one line. Explain why something matters in terms of people and outcomes ("newcomers get lost", "a bug could slip through unnoticed", "builds take 10 minutes"), not in code terms. Keep file paths and code out of the parts meant for me. Put them in a separate "Details for the agents" part at the end.`;

const REPO_CARE_PIPELINE: PipelineStarter = {
  key: "repo-care",
  name: "Repo care",
  description: "Survey → Pick areas with me → Deep dive → File tickets → Launch delivery",
  promptOptional: true,
  defaultPrompt: "full survey",
  steps: [
    step({
      id: "survey",
      name: "Survey",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `You are the first step of a "Repo care" pipeline. It checks the health of this repository, turns every problem I care about into a ticket, and then starts delivery pipelines for the tickets I pick. The next step picks the areas with me, and it sees only what you write. Do not change any files, branches or tickets.

Input (empty or "full survey" means survey everything; otherwise a focus hint, or areas to skip):
{{input}}

${PLAIN_TALK}

1. Orient yourself. Find the repository root, its remote, and its default branch (from git). Find the stack, languages and package managers. Find out how the repo is installed, built, tested and released, and read its own instructions (README, AGENTS.md, CLAUDE.md, CONTRIBUTING). Read the ledger at \`docs/repo-care.md\` if it exists: earlier runs' areas, what was done, and what was ticketed or parked. Also use any memory you have about earlier Repo care runs on this repo. Find the issue tracker this repo uses and whether you have tools for it, and look for open tickets from earlier Repo care runs, so they are not filed twice.
2. Gather cheap signals, read-only. Use parallel read-only subagents where that helps. Check:
   - whether the documented install, build, lint, typecheck and test commands work, and how long they take;
   - outdated and vulnerable dependencies, with the ecosystem's own audit tools if they are installed (never install anything globally);
   - the CI configuration, and recent CI status if a forge CLI is available;
   - directory layout and naming;
   - large files and hotspots (files that change most often, from git log);
   - dead or orphaned files;
   - TODO/FIXME density;
   - how fresh the docs are;
   - patterns that look like committed secrets;
   - agent instructions.
   Skip any check that would take more than a few minutes, needs credentials, or changes state, and note it. Never write outside a temp folder. If a tool would modify the tree (a formatter, for example), use its check mode.
3. Grade each area A–F, or "n/a", with the 1–3 most obvious issues and their evidence. Use exactly these area names, so runs can be compared over time:
   1. Structure & organisation (layout, naming, module boundaries)
   2. Dead code & clutter (unused files, exports, dependencies, stale config)
   3. Dependencies (outdated, vulnerable, duplicated, unpinned)
   4. Tooling & quality gates (lint, format, typecheck, pre-commit)
   5. Tests (gaps, flaky or slow tests, missing harness)
   6. CI/CD & developer experience (setup, scripts, build speed)
   7. Docs & onboarding (README, CONTRIBUTING, decision records)
   8. Agent-readiness (AGENTS.md/CLAUDE.md, how easy the code is to navigate)
   9. Security & secrets
   10. Performance
   11. Architecture & design debt (coupling, duplication, shallow modules)
   12. Accessibility & UI consistency (only if the repo has a user interface)
   Bugs you notice on the way that fit no area go in their own "Bugs" group.
4. Judge honestly. If nothing is worth an agent's time, say so plainly with the verdict HEALTHY. Do not invent work. Otherwise give the verdict NEEDS CARE and rank the areas worth working on by value against effort. Prefer areas the ledger has not covered recently, unless they got worse. If the input names areas, survey those more deeply and the rest only lightly.

Finish with:
- A plain summary for me: what this repo is and does, in 2–3 sentences; how healthy it is overall; the verdict.
- A scorecard table: area, grade, and one plain sentence saying why.
- Every area worth working on, ranked, including Bugs if there are any. For each: what is wrong in plain words, why it matters, and the rough effort (small, medium or large).
- Details for the agents: repo root, remote, default branch, stack, each command and whether it worked, evidence per area (file:line, numbers), the checks you skipped, the issue tracker and your tools for it, open Repo care tickets, overlapping open pull requests, and a summary of the ledger.`,
    }),
    step({
      id: "pick",
      name: "Pick areas with me",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `Help me pick every area this Repo care run should work on. I may care about several: we keep all of them, and none gets lost.

Survey:
{{steps.survey.output}}

What I started the run with:
{{input}}

${PLAIN_TALK}

1. Start with a short message (send it with your send-to-user tool if you have one): what this repo is, how healthy it is, the scorecard in plain words, and the areas worth working on.
2. If the verdict is HEALTHY, say so and ask whether to stop here or pick areas anyway.
3. Ask which areas to work on, with your question tool, as one multiple-choice question where I can pick several. List the ranked areas from the survey, recommended ones first, each with 1–2 plain sentences on what would get better and why that matters.
4. Then, for each area I picked, ask at most one question about its scope: which of its issues to include (again pick several, all recommended ones selected by default), and anything to leave out. Pick sensible defaults yourself for the rest, such as how deep to go and what "done" looks like, and tell me what you picked.
5. Do not change any files and do not file tickets yet: a later step files them.

If I choose to stop, finish with the line \`STOP\` and a plain one-line reason. Otherwise finish with the area briefs:
- A plain summary for me of what we agreed, area by area.
- Details for the agents, per area: the area, scope, non-goals, depth, done criteria, and every point we settled under "Decided, do not ask".`,
    }),
    step({
      id: "deepdive",
      name: "Deep dive",
      modelSelection: claude("claude-opus-5-5", "high"),
      promptTemplate: `If the area briefs below start with \`STOP\`, hand off \`STOP\` with its reason right away and do nothing else.

Audit each chosen area in depth, and turn what you find into work packages. Each package becomes one ticket, and a delivery pipeline builds it as one pull request. Do not change any files or tickets.

Area briefs:
{{steps.pick.output}}

Survey:
{{steps.survey.output}}

${PLAIN_TALK}

1. Stay strictly inside the chosen areas and their scope. Anything outside goes on a Parked list, one line each, and not into a package.
2. Audit thoroughly and in parallel. Split each area into a few independent slices and give each slice to a read-only subagent. Each subagent returns concrete findings: evidence (file:line, command output, numbers), impact, a suggested fix, and its confidence. Verify the findings yourself. Drop false positives, and drop matters of taste that the repo's own conventions don't back.
3. Respect the repo's existing conventions and decisions (docs, decision records, config). Do not propose rewrites or new frameworks unless a brief asked for that depth. Leave out what an open pull request or an open ticket already covers, and name it instead.
4. Group the findings into work packages, per area. Each package is one coherent pull request that can be reviewed on its own and merged on its own where possible. Size it S, M or L, and split most L packages. Mark the dependencies between packages, also across areas, and rank all packages by value against risk.
5. For each package, write a delivery brief that a delivery pipeline can carry out with no other context: goal, why, scope, non-goals, findings with evidence, approach, acceptance criteria, how to verify, risks, and the points under "Decided, do not ask" from its area brief. Mark a package that describes an unfixed security hole as sensitive.

Finish with:
- A plain summary for me: what you found in each area, in a few sentences. Then one table of all packages: number, area, plain-language title, what it makes better for the people who work on this repo, size, risk, and what it depends on.
- The Parked list, as plain one-liners.
- Details for the agents: the full delivery brief for each package, their order, and their dependencies.`,
    }),
    step({
      id: "tickets",
      name: "File tickets with me",
      modelSelection: claude("claude-opus-5-5", "medium"),
      promptTemplate: `If the deep dive output below starts with \`STOP\`, hand off \`STOP\` with its reason right away and do nothing else.

File a ticket for every work package I want to keep, so nothing gets lost, whether or not we build it now.

Deep dive:
{{steps.deepdive.output}}

Area briefs:
{{steps.pick.output}}

${PLAIN_TALK}

1. Per area, ask me one multiple-choice question with your question tool: which of its packages to keep. Select all by default, and for each give its title, what would change and why it helps, in one plain sentence. Whatever I leave out is dropped.
2. Tracker: use the issue tracker the survey found, with whatever tools you have for it (MCP servers, T3 issue tools, a forge CLI). Never assume a team, project, state or label name: look them up. If the tracker has several teams or projects that could fit, ask me once. If you have no tracker tools, ask me where to record the packages instead; by default they go into the ledger as open items.
3. File one ticket per kept package. Check for duplicates first: if an open ticket already covers it, link that one instead. A ticket gets a plain-language title and description, the area it belongs to, and the delivery brief in a collapsed agent-notes section. Link dependencies between tickets if the tracker supports it. Keep the tickets of one area together with what the tracker offers (a parent ticket, project or existing label); do not create new labels or projects without asking me.
4. Sensitive packages: if the tracker or repository is public, never put details of an unfixed security hole in a public ticket. Use a private place if the tracker has one (a private security advisory, a confidential issue), otherwise ask me.
5. Ledger: prepare an entry for \`docs/repo-care.md\`. If the file does not exist, also prepare its skeleton: a short plain intro saying what Repo care is, and a table of runs. The entry records today's date, the areas with their survey grades, each kept package with its ticket, the dropped packages, and the parked items. Do not commit it yourself: a delivery run adds it. If you have a memory tool, also save a short project memory of this run.
6. Do not change code.

Finish with:
- A plain summary for me: the tickets filed, per area, and what was dropped.
- Details for the agents: per ticket, its ID and link, area, size, risk, dependencies and its final delivery brief, ranked; the ledger entry text (and the skeleton if needed).`,
    }),
    step({
      id: "launch",
      name: "Launch delivery",
      modelSelection: claude("claude-sonnet-5-5", "medium"),
      promptTemplate: `If the tickets output below starts with \`STOP\`, or lists no tickets, hand off a plain one-line summary and start nothing.

Ask me which tickets to start delivery pipelines for now. The rest stay filed for later.

Tickets:
{{steps.tickets.output}}

Survey (for the repository's details):
{{steps.survey.output}}

${PLAIN_TALK}

1. Ask me with your question tool, as one multiple-choice question where I can pick several: which tickets to launch now. List every ticket that depends on nothing still unmerged, in ranked order, each with its area, its plain title and its size. Recommend a few with high value and low risk, and say that a handful at a time keeps the reviews manageable. Mention the tickets that must wait for another one, and which. If I pick none, finish with the summary below.
2. Pipeline: list my pipelines with \`list_pipelines\` and use "Feature delivery", or the one meant for delivering a change. If it is missing, or several fit, ask me.
3. Project: find the project in the app's project list whose repository is the one the survey describes (match its remote URL or root path), and pass its projectId explicitly. If none or several match, ask me.
4. Add these lines to every brief:
   - This is part of a Repo care run on the area <area>. Stay inside this ticket's scope, and list anything else you notice as a follow-up instead of fixing it.
   - Never push to a colleague's branch: make a new branch, credit them, and link to it from their pull request.
   - Propose follow-up tickets to me instead of filing them.
   - Poll anything you wait on in the background instead of ending a turn to wait for a message.
   - Whenever you write to me (questions, summaries, the review guide), explain it like I'm five, for someone who doesn't know this codebase: plain words, a short explanation of any technical term, and why it matters for people, not code.
   - For the first ticket you start only: also add the ledger entry (and the skeleton, if there is one) to \`docs/repo-care.md\` in this pull request.
   If I launch none, add the ledger entry to the agent notes of the highest-ranked ticket instead, so whoever builds it adds the entry.
5. Start each chosen ticket with \`start_pipeline\`, \`worktree: true\`, the projectId, the ticket as \`issue\`, and its brief as \`prompt\`. Do not wait for the runs to finish.
6. If you have a memory tool, add the launched runs to the project memory.

Finish with a plain-language table: ticket, area, what it will make better, run link (or "later"). Then list the tickets that wait for another one, and what they wait for.`,
    }),
  ],
};

export const PIPELINE_STARTERS: ReadonlyArray<PipelineStarter> = [
  FEATURE_DELIVERY_PIPELINE,
  PR_VISUAL_REVIEW_PIPELINE,
  BACKLOG_TRIAGE_PIPELINE,
  REPO_CARE_PIPELINE,
];

export const withStarterRuntimeMode = (
  steps: ReadonlyArray<PipelineStarterStep>,
  runtimeMode: RuntimeMode,
): ReadonlyArray<PipelineStep> => steps.map((starterStep) => ({ ...starterStep, runtimeMode }));
