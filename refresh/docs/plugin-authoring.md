# Refresh plugin authoring

## `ctx.config`

This section will document the configuration snapshot available during activation.

## Route patterns

Call `ctx.registerHttpRoute(pattern, handler)` during `activate(ctx)`. Patterns are relative to
`/api/plugins/<pluginId>/`. The host authenticates requests and strips the `Authorization`, `Cookie`,
and `DPoP` headers before calling `handler(request, match)`.

- `items` matches that exact path.
- `items/:id` matches one nonempty segment after `items/`. For `items/42`, `match.params.id` is `"42"`.
- `files/*` matches the `files` prefix. For `files/a/b.txt`, `match.rest` is `"a/b.txt"`.
  Use `*` as the entire final segment. An empty remainder gives `match.rest` the value `""`.

Exact routes take precedence over parameter routes, which take precedence over wildcard routes.
Within a kind, the route that matches more segments before any `*` wins, with registration order
breaking ties. For example, `files/docs/*` handles `files/docs/a.txt` ahead of `files/*`.

Registration throws for invalid patterns and for equivalent patterns in the same plugin.
Renaming a parameter leaves the match unchanged, so `items/:id` and `items/:key` are duplicates.

## `lifecycle`

This section will document manifest timeouts for activation and cleanup.

## `ctx.threads`

From a running Refresh server, call `ctx.threads.start` with a project ID, title, prompt, and a key to create a native thread and start its first turn. Save the returned `threadId` and `turnId` to read the result later. Reuse the key when retrying the same request, including after the host restarts. Use a new key to start another thread.

Refresh uses the project's new-thread model defaults when you omit `model`. It starts in the project root by default. Pass `workspace: { type: "worktree", baseRef: "main" }` to run in a separate Git worktree.

```js
const turn = await ctx.threads.start({
  projectId,
  title: "Review release notes",
  key: `release-review-${releaseId}`,
  prompt: "Read the release notes and give a short verdict.",
  outputSchema: {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
  },
});
const result = await ctx.threads.result(turn, { signal: request.signal });
```

`ctx.threads.result` waits for the turn to finish. A completed result contains the last assistant `reply`, the submitted `output` when available, and `usage` when the provider reported token counts. Aborting `signal` ends that call while the turn continues. Use the same turn IDs to wait again.

## `ctx.textGeneration`

Call `ctx.textGeneration.generate({ prompt, projectId?, model? })` for a one-off
classification, summary, or other short text result. It resolves to `{ text }`
without creating a thread.

```js
const { text } = await ctx.textGeneration.generate({
  prompt: "Classify this request as billing or support: My invoice is missing.",
  projectId,
});
```

Omit `model` to use the environment's text generation model, including any
model override for the supplied `projectId`. Refresh passes the prompt
through verbatim and uses its native provider routing, credentials, and
quota fallback. The promise rejects if generation fails or produces no text.
For structured results, use `ctx.threads` with an `outputSchema`.

## `ctx.tools`

This section will document how plugins register tools on the built-in MCP endpoint.

## `openThread`

This section will document how a plugin slot opens a native thread.
