# Cross-review

Have other agents review what a thread changed. Each reviewer reads the change and lists findings. The thread's own agent then weighs every finding, fixes the ones it agrees with and says why it rejected or deferred the rest. Reviewers look again at what changed, round after round, until they find nothing new or the round limit is reached.

## Start a cross-review

- **Menu**: Open the thread's menu (sidebar, command palette, or the mobile thread menu) and choose **Cross-review…**.
- **Composer**: Type `/cross-review` and press Enter. It starts right away with your saved choices.

The start dialog sets up one cross-review:

- **Reviewers**: Each other provider that is signed in and can return a review joins, with the model, effort, and speed set for it in **Settings → Chat → Cross-review**, or its default model. Choose **Choose** to change who reviews this time, or a reviewer's model, effort, or speed (**Fast**, where the model has it).
- **Also review with the thread's model**: The thread's own model reviews too, in a thread of its own, so it reads the change without its earlier reasoning. Below it, pick another model, effort, or speed from the same provider for this review. Turn this on with no other reviewers for a self-review.
- **Rounds**: 1 to 5, or **Until reviewers find nothing new** (at most 10 rounds).
- **Ask before each step**: Pause when reviews come in and after each round.

K2 Code remembers these choices for the next cross-review and for `/cross-review`. Change them any time in **Settings → Chat → Cross-review**.

A cross-review starts when the agent finishes its current turn. Reviewers run in side chats; **Open review thread** in the details shows what a reviewer did.

## Follow and answer it

A bar above the composer shows where the cross-review stands. **Details** opens every round: each reviewer's verdict, its findings by severity (Blocker, Major, Minor, Nit), and what the agent decided for each one.

With **Ask before each step** on:

- **When reviews come in**: Choose **Choose findings** to untick findings you don't want fixed and add a note for the agent, then send them. **Send all** sends every finding; **Finish** ends the cross-review without sending.
- **After each round**: **Review again** starts the next round on what changed since the last one; **Finish** ends it.

**Stop** ends a running cross-review and stops its reviewers. Your own messages can still be sent while one runs; it waits for the agent to finish before the next step.

**Copy as Markdown** in the details copies the whole cross-review, ready to paste into a pull request or an issue.

## Full audit

A full audit reads the whole project from scratch instead of what a thread changed. Each reviewer, and the thread's own model unless you turn it off, audits the project on its own. The thread's agent then weighs all the findings, its own included, fixes the ones it agrees with and says why it rejected or deferred the rest. Later rounds review those fixes, as in a cross-review.

- **Menu**: Choose **Full audit…** in the thread's menu. **Focus** tells every auditor what to look at most closely, such as the sign-in flow or how data is saved.
- **Composer**: Type `/audit`, or `/audit` followed by a focus, and press Enter. It starts right away with your saved choices.
- **Mobile**: Choose **Full audit** in the thread menu. It starts with your saved choices and no focus.

A full audit needs no changes to start: any thread that has sent its first message can run one, and its agent makes the fixes there. Each auditor reports at most 40 findings, the most severe first, so a focus helps in a large project. Reading a whole project takes longer and uses more of each provider's usage than a cross-review.

## Review files

**Settings → Chat → Cross-review → Review files** saves each review as Markdown in the project, in **Review folder** (`docs/reviews` by default):

- **Keep out of git** (default): Git ignores the folder on this machine.
- **Commit with the project**: Git tracks the files like any other change.
- **Don't save**: Reviews stay in K2 Code only.

## Good to know

- Reviewers share the thread's checkout and are told not to edit files. If one changes files anyway, its review is marked in the details.
- A cross-review runs in a main thread, not in a side chat, a subagent or a workflow step.
- Reviewers use their own provider's usage, like any other thread.
- On mobile, the bar above the composer shows a running cross-review with **Stop**, **Send all**, **Review again** and **Finish**. Choosing findings and reading them in detail happen on web and desktop.
