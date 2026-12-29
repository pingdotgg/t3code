# Tandem: planner and actor

Tandem ([19_desktop-control.md](19_desktop-control.md)) began with one model doing everything:
the thread's agent screenshots a display with `desktop_observe`, finds the element, clicks it with
`desktop_act`, and looks again to check. Each look sends a full frame to a strong model, so
"click Sam Rivera's DM" costs two big image turns. This page splits that work into two roles,
so a cheap vision model does the looking and clicking and a strong model keeps the judgment.

The split already half-existed. The thread's agent is a provider-agnostic planner, and the Holo
click finder is a perceiver for one question ("where is X?"). What this adds is a slot for any
vision model instead of a Holo URL, a step loop that looks, acts and checks, and a hand-off that
returns to the planner when the actor should not decide.

## Boundaries

- **Planner.** The thread's own agent, whatever provider and model the thread runs. It reads the
  request, decides what to do, and sends steps. It is not new code: Tandem's pill starts it with
  the **Planner model** setting (`desktopControlPlannerModelSelection`), else the default model,
  else the latest thread's model.
- **Actor.** A server service, `desktopControl/Actor.ts`, that takes one frame and one question
  and answers in JSON. It never plans and never sees the conversation. Its model is the **Actor
  model** setting (`desktopControlActorModelSelection`).
- **Step loop.** `desktopControl/Steps.ts`, behind the `desktop_step` MCP tool. It turns each step
  into a `desktop_act` line, asks the actor where the target is, runs the line through
  `DesktopControl.act`, and asks the actor whether the expected result is on screen. Stops,
  steers and the user taking the mouse work exactly as they do for `desktop_act`, and any stop
  ends the whole loop, not just one step.
- **Off by default.** With no actor model set, `desktop_step` is not offered and Tandem works as
  before. `desktop_observe` and `desktop_act` stay, so the planner can always fall back to looking
  for itself.

When the actor model is set, frames go to a second provider, the actor's, as well as to the
thread's. The person chooses that provider in settings.

## The hand-off

The contract lives in [`packages/contracts/src/desktopControl.ts`](../../packages/contracts/src/desktopControl.ts)
(`DesktopStepInput`, `DesktopStepResult`), so either side can be swapped without the other
noticing.

Planner to actor, per step:

| Field    | Meaning                                                                                                                                                                |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action` | `click`, `double-click`, `right-click`, `type`, `press`, `scroll`, `open`.                                                                                             |
| `target` | What to act on, in words ("Sam Rivera in the Slack sidebar"). Required for clicks; optional for `type`/`scroll`, which then act where focus or the pointer already is. |
| `text`   | The text to type, the keys to press (`cmd+t`), the app to open, or the scroll direction.                                                                               |
| `expect` | What the screen should show afterwards ("the DM with Sam Rivera is open"). The actor checks it.                                                                        |

Actor to planner: one result per step (`done`, `escalated`, `failed`, `skipped`), where a target
was found in screenshot pixels, how long it took, and what the actor saw when it checked `expect`.
The first escalation ends the batch and says why:

| Reason       | When                                                                |
| ------------ | ------------------------------------------------------------------- |
| `not-found`  | The target is not on this display.                                  |
| `ambiguous`  | More than one thing matches and the description does not say which. |
| `unexpected` | The step ran but the screen does not show `expect`.                 |

An escalation returns text only. The planner calls `desktop_observe` when it wants to look, so a
batch of routine steps sends no frame to the planner at all; that is where the savings come from.
The actor does not second-guess the planner: it clicks its best guess, and steps that send,
delete or publish run like any other. Tandem keeps one permissive mode; the user's stop is the
brake.

## Data model

Two nullable `ModelSelection` settings, both server settings with web and mobile controls in
Settings → Tandem. No persistence beyond settings: a step batch lives for one tool call, and its
results go into the thread's tool output like any other tool's.

## Provider interfaces

The actor reaches a model through `TextGenerators` (model APIs set up in Settings > Providers),
which now accept images:

- `anthropic` (Claude Haiku, Sonnet, Opus) sends base64 `image` blocks.
- `openaiCompatible` sends `image_url` data URLs. This covers OpenAI, Gemini's OpenAI endpoint,
  OpenRouter, and local servers such as Ollama, LM Studio and mlx-vlm (where Holo runs).

Agent providers (Claude Code, Codex, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code,
fx) are **not supported as the actor**: each one-shot call starts a CLI process, which costs
seconds before the model reads the frame, so the actor would be slower than the planner it
replaces. Any of them can be the planner. Picking one as the actor fails with a reason that says
to add a model API instead.

Coordinates: the actor is told the image's size and answers in its pixels; the loop clamps them
to the image. Some models answer each axis as a range (`"x": [24, 54], "y": [55]`), read as its
midpoint. When a Holo click finder is configured (directly or through TruSphere), click steps skip
the actor and go to `desktop_act` as described clicks (`click "<target>"`), so Holo's 0–1000
answer and ultrawide zoom place them; a not-found click then fails the step rather than escalating.
The actor still places the focus click for `type` and `scroll`, and checks every `expect`.

## How we know it is right

Unit tests (`Steps.test.ts`, with a fake actor and a fake desktop) prove the loop: a step becomes
the right `desktop_act` line, each escalation reason ends the batch at the right step, a stop ends
the loop, sending steps run without a hand-back, and a missing actor model gives a plain reason.

Accuracy and latency need a replay against real models, measured as:

- **Accuracy**: share of steps whose found point falls inside the target's labelled box, and share
  of `expect` checks that agree with the labelled after-frame. A wrong click counts against
  accuracy even when a later check catches it.
- **Escalation quality**: share of steps that should escalate (missing or ambiguous targets,
  wrong results) that do, and share of routine steps that escalate when they should not.
- **Latency**: wall-clock seconds per step from tool call to result, median and p90, with the
  model API's time reported apart from Tandem's own.
- **Cost**: model input and output tokens per step, planner and actor separately.

Baseline is today's path: the planner model doing observe, act and observe again for the same
task. The replay covers the common tasks: open an app, switch display, click a sidebar item, open
a new tab, type in a composer, plus controls that must escalate (send a message, a name that
appears twice, a target that is not there). Frames are synthetic or scrubbed, with no real names
or messages, and each fixture stays under 1 MB.
