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

This section will document how plugins start native threads and work with turns.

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
