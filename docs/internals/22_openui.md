# OpenUI answers

Behind the server-scoped Labs setting `openUiEnabled` (on by default), agents answer informational or
interactive replies with one fenced `openui-lang` block instead of a wall of text, and chat on web and
desktop draws the block as cards, tables, steps, charts and forms. [OpenUI](https://github.com/thesysdev/openui)
(MIT) is a compact language a model writes to describe UI; `@openuidev/lang-core` parses it and
`@openuidev/react-lang` renders it while it streams.

## Security review

An adversarial review of the renderer (script and HTML injection, data leaks, actions without a click,
resource exhaustion) found no injection and no action without a click. It found, and the code now
closes, two denial-of-service paths (shared references and tables that expand into millions of
nodes, bounded by an expanded-size cap and per-list caps), invisible characters in drafts, fences
drawing for text the assistant did not write, hidden `@OpenUrl` destinations and a nesting-limit
bypass. Each has a regression test. Treat a new component or action as a new review.

## One library, two readers

[`packages/openui`](../../packages/openui/src/library.ts) holds the only component library agents may
use: 17 components as zod schemas. Two things read it, so they cannot drift apart:

- the server writes the prompt's component signatures from it (`toSpec()`), and
- the web client builds its renderers from it with `createHubOpenUiLibrary`, which requires one
  renderer per component name.

Prop order is the positional argument order the model writes, so reordering a prop breaks answers that
are already stored. The library is small on purpose: every component costs prompt tokens on every turn,
and each one is drawn by hand.

## The prompt is ours, the signatures are theirs

lang-core's `generateSystemPrompt` is 5.5 to 6.5 KB and begins "Your ENTIRE response must be
openui-lang", which is the wrong shape for a chat reply that is mostly prose with one block, and is over
the 4,000-byte entry Codex keeps whole. So only the component signatures come from lang-core. The rules
around them (when to use a block, when to stay plain, the syntax in a few lines) are in
[prompt.ts](../../packages/openui/src/prompt.ts), as two self-contained sections that
`t3CodeOrchestrationSections` appends when `openUiRouting` is on. Flag off, the instructions are
byte-for-byte what they were.

The rule agents get: informational or interactive answer, then one plain sentence that stands alone and
one fenced block; short replies, pure code or file answers and any format the user named stay plain. The
sentence matters because a client that cannot draw the block (Slack, Tandem's voice) shows the block as
code; mobile rewrites it to plain markdown.

## Why the block is a markdown fence

The block lives inside ordinary markdown, so every provider, client, search, copy and export keeps
working with no new message type, and a client without a renderer degrades to a code block. Web hooks the
`pre` renderer in `ChatMarkdown` next to the mermaid branch and falls back to the normal code block when
the flag is off, the program does not parse, or it is too large.

Only the assistant's own message text may draw: `ChatMarkdown` takes an `openUi` prop (off by default)
that only the assistant message row passes. A PR body, a user message, a trigger body or a relayed
message with an `openui-lang` block stays a code block, or it could pose as native controls.

## Treat the model as hostile

- Source length is not the cost. lang-core expands a shared reference as a tree, so `a1 = [a0, a0, ...]`
  chains grow exponentially, and the parser itself pays that before anything renders. Every update,
  streaming included, first measures the program with `openUiExpandedSize`
  ([expandedSize.ts](../../packages/openui/src/expandedSize.ts)): reference uses, table cells, `@Each`
  bodies and chart points counted as the renderer would visit them, from the raw statements and before
  lang-core parses. Over the cap, a reference cycle, or text a plain tokenizer reads differently from
  the renderer (a line-leading fence, `]]>`) leaves the code block. Renderers also cap rows, columns,
  list items and tabs, and say how many they left out. Anything that parses model text, the mobile
  converter included, calls the nesting check and this counter first.
- Only the registered components render. Text goes through React text nodes. No HTML, images, frames,
  embeds, or CSS from props.
- No `toolProvider` is passed, so `Query()` and `Mutation()` can never run, and our prompt does not
  teach them.
- Links and `@OpenUrl` accept `http` and `https` only and open through the normal external
  link path on a user click, and a link button shows the host it opens. Text drawn from a program, and
  drafted from it, has format and control characters removed (bidi overrides, zero-width and tag
  characters), so a label reads as it is.
- **Actions never send anything.** A button, a form submit or `@ToAssistant` drafts text into the
  composer, with any hidden `context` shown in it, and the user sends it. That is the one reviewable
  path; views with no composer render the controls disabled.
- Third-party behavior we switched off, because it reaches the network:
  - `@openuidev/lang-core` has a `postinstall` script that posts install telemetry unless opted out.
    `pnpm-workspace.yaml` sets `allowBuilds: "@openuidev/lang-core": false`, so it never runs. Its
    runtime telemetry is opt-in (`OPENUI_RUNTIME_TELEMETRY_ENABLED`) and stays off.
  - `@openuidev/react-lang` auto-mounts a devtools widget in development that downloads a CDN build.
    apps/web aliases `@openuidev/devtools` to an empty stub.
    Tests assert zero network calls while a block renders and while the prompt is generated.

## Tandem (planned, not built)

Tandem's long answers go to `tandem_show_answer` and the native floating reader panel. The plan, to
build once that design settles:

1. `tandem_show_answer` keeps taking text. If the text contains an `openui-lang` fence, the **server**
   parses it with lang-core, drops anything outside our library, and sends the reader panel a small block
   tree (the same 17 kinds, plain JSON: kind, props, children). The helper never parses OpenUI.
2. The SwiftUI reader draws that tree with about 17 small views. We do not adopt OpenUI's Swift package:
   it is 13.7k lines, needs swift-tools 6.4 and a swift-syntax macro build, and renders a program we
   already flatten on the server.
3. Actions in the reader are inert (the panel has no composer). A button in a Tandem answer is offered
   as a spoken follow-up the user can say, never as a click that sends.
4. The pill bubble keeps the one-sentence lead-in only. Long answers go to the panel.

## Client status

- Web and desktop: draw blocks (this change).
- `apps/mobile`, `apps/mobile-nitro`, and bot replies to channels like Slack: no renderer. A closed
  fence is rewritten to ordinary markdown by `openUiFencesToMarkdown` (`@t3tools/openui/toMarkdown`)
  where the assistant text is prepared for display. A fence it cannot convert with certainty (a parse
  problem, an unknown component, an unclosed fence while streaming, over the size limits) stays the
  code block it was. Every string from the model is escaped, an action's url or message is never
  written out, and bare URLs are broken so no client autolinks them. The flag is on by default, so
  this is what those clients show. A React Native renderer could reuse `@t3tools/openui` unchanged.
