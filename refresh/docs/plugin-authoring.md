# Refresh plugin authoring

## `ctx.config`

Declare settings in the manifest's `configSchema`. Each call to `activate(ctx)` gets a
frozen `ctx.config` snapshot. The host keeps saved values that match the declared types and
enum options, discards undeclared or invalid entries, and fills missing settings with their
declared defaults. A setting without a saved value or a default is absent. Assigning to the
snapshot throws.

Saving configuration replaces the previous saved values and reactivates the plugin. Refresh
withdraws the old routes and tools and runs the registered cleanup callbacks before calling
`activate(ctx)` with the new snapshot. If activation fails or times out, Refresh pauses the
plugin in safe mode and keeps the saved configuration.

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

Set `lifecycle` in the `refresh` section of `package.json` to adjust either deadline. Both
fields are optional and measured in milliseconds.

| Field               | Default | Allowed range |
| ------------------- | ------: | ------------: |
| `activateTimeoutMs` |   5,000 |  1,000–60,000 |
| `disposeTimeoutMs`  |   1,000 |    100–10,000 |

`refresh plugin add` rejects values outside these ranges. Refresh publishes an activation's
routes and tools together after `activate(ctx)` succeeds within its deadline. If activation
throws or times out, Refresh discards the registrations and runs the registered cleanup
callbacks. The plugin list shows the reason the plugin entered `safe_disabled`.

### Register routes and cleanup during `activate(ctx)`

Call `ctx.registerHttpRoute` and `ctx.onDispose` before `activate(ctx)` returns or its promise
settles. Calls after activation throw. `ctx.tools.register` remains available while the plugin
is active.

Each `ctx.onDispose` callback has its own `disposeTimeoutMs` deadline. When a callback times
out, Refresh logs a warning and proceeds with the remaining cleanup. Use asynchronous work
for activation and cleanup so the host's timers can run.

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

Call `ctx.threads.send(threadId, { key, prompt, model?, outputSchema? })` to start another turn in the same thread after a completion, failure, or interruption. Use a new key for each new turn and reuse that key to retry the same send. When you omit `model`, Refresh resolves the project's new-thread model defaults. Both `start` and `send` reject before writing a thread or message if the project is missing, the selected Provider instance is disabled, or no usable model resolves.

`ctx.threads.result` waits for the turn to finish. Read `ending` to tell whether the turn `completed`, `failed`, or was `interrupted`. Failed turns carry the failure reason in `detail`. The result includes the turn's last assistant `reply`, its submitted `output` when available, and `usage` when the Provider reported token counts.

Call `await ctx.threads.interrupt(turn)` to request a stop for that turn, then call `result(turn)` to read its final state. Aborting the `signal` passed to `result` ends only the wait. The turn continues, and you can use the same IDs to wait again.

A thread started by a plugin carries its plugin ID in the native thread read model. Deactivation, reactivation, and uninstall reject that plugin's outstanding result waits with `插件已停用`. The threads remain available in Refresh and any running turns continue.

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

Use `ctx.tools.register({ name, description, inputSchema, timeoutMs?, handler })` during activation or while
the plugin is active. The name must use lowercase ASCII letters, digits, and underscores. The
input schema is a JSON Schema object. The handler receives the arguments and `{ threadId }`,
and returns text or `{ json: value }` for JSON output.

Refresh compiles `inputSchema` at registration using its Draft 2020-12 validator. Registration
throws if the validator cannot compile the schema. Refresh validates arguments before invoking
the handler and returns an MCP tool result with `isError: true` when the arguments fail validation.

The host waits up to `timeoutMs` for the handler. It defaults to 60,000 milliseconds, and registration
throws unless the supplied value is greater than zero and at most 600,000 milliseconds. A thrown
exception, rejected promise, or timeout returns `isError: true` to the calling agent. The session
can continue calling tools. A timeout ends the caller's wait and the plugin's pending work may
still complete.

Registration returns `{ exposedName, dispose }`. The MCP name is `plugin_<normalized_id>_<name>`.
Normalization lowercases the plugin ID and replaces punctuation with underscores. Registration throws
if a built-in tool or another registration already uses the name. Call `dispose()` to withdraw the
tool. The host also withdraws a plugin's tools when it deactivates or reactivates the plugin.

Tools are available through the built-in MCP endpoint to Refresh agent sessions. Provider clients
that reload on `notifications/tools/list_changed` see updates immediately. Clients that freeze the
tool list for a turn can discover and invoke active tools with `tool_search` and `tool_call` when
those entry points are available. Other clients see updates when their next session starts.

## `openThread`

Every Web and Desktop plugin slot (`sidebar`, `main`, `config`) receives `openThread(threadId: string): Promise<boolean>` on `PluginSlotProps`.

- Resolves `threadId` in the plugin host's currently connected environment and navigates to the native thread view.
- Side-chat threads follow Refresh's native routing rule: Refresh navigates to the parent thread and opens the side chat as a tab in the right panel.
- Resolves to `true` when the thread exists and navigation completes.
- When the thread does not exist or has been deleted, displays a non-blocking top-right toast, leaves the current page in place, and resolves to `false`.

```tsx
export const slots = {
  main({ openThread }) {
    return (
      <button type="button" onClick={() => void openThread(threadId)}>
        Open thread
      </button>
    );
  },
};
```
