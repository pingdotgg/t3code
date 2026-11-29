# MCP servers and skills

T3 Code can add MCP servers to the agent sessions on an environment and hide skills from its
agents. There's no settings page for this yet: edit the environment's
`<t3-home>/userdata/settings.json` (`~/.t3/userdata/settings.json` by default), or ask an agent to.
T3 Code reads the file as soon as it's saved. Agent sessions get the change when they next start.

If the file isn't valid JSON or holds a value T3 Code can't read, T3 Code runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Add servers under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Every `env` and `headers` value counts as a secret. When the file loads, T3 Code moves it to the
environment's secret store and rewrites the entry in its own form, with the value left empty and
`"valueRedacted": true`. Keep that line to keep the secret, or write a new value over it to replace
it. If the secret store can't take a value, it stays in the file, the server log says so, and the
next load tries again. Secrets are stored under the server's name, so after renaming a server its
secret values show as empty again; write them in once more. Set `"enabled": false` on a server to
switch it off without removing it. The names `t3-code` and `t3-code-direct` are taken by T3 Code's
own servers.

These servers come on top of the ones each agent loads from its own config, which T3 Code never
edits. Claude, Codex, Cursor, OpenCode and the ACP agents (such as Grok, Kiro and Antigravity) get
them; an ACP agent that doesn't support URL servers gets only the command ones. OpenCode 1.x gets
them only when T3 Code starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

`projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
