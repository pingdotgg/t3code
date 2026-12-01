# Plugins

Open **Settings → Plugins** and select the environment you want to change. On mobile, open the environment's settings. Install a package from the catalog, then enable it. The environment stores the installation. Other clients connected to it can use the contributions they support. Some features, such as desktop windows and fonts, also have controls on each device.

Provider packages use a CLI installed on the environment's machine. Follow the package's setup instructions before selecting its provider in a thread. Automation workers run code on that machine as the server's operating-system user. Review the worker and its configuration before enabling it. The [catalog](../../plugins/README.md) links to individual packages and their prerequisites.

## Sync a composer draft

Install and enable **Cross-device Composer Drafts** in the environment. In its Plugins settings, create a private key on one device and use the same key on your other paired devices. Draft sync shares unsent text in existing threads. Attachments and drafts for threads you have not created yet stay on the device.

The environment stores the shared text. If two devices edit it before receiving each other's changes, the composer lets you choose which version to keep. Disconnect a device in Plugins settings to stop syncing there.

## Write a command

Create a directory on the environment's machine and save this file as `t3-plugin.json` inside it.

```json
{
  "apiVersion": 1,
  "id": "my-review-tools",
  "name": "My review tools",
  "version": "1.0.0",
  "contributes": {
    "commands": [
      {
        "id": "review",
        "name": "Review current changes",
        "prompt": "Review the current changes and identify any missing tests."
      }
    ]
  }
}
```

In Plugins settings, enter the directory's absolute path, install the package, and enable it. Open a thread in that environment. On web or desktop, choose **Review current changes** in the command palette. On mobile, type `/` in the composer and select the command. You can edit the inserted text before sending it.

The server copies the manifest during installation. To pick up an edited manifest, remove the installation and install it again. Disable a plugin in Settings to turn off its contributions. If you installed a separate CLI, gateway, or editor extension, manage that companion where you installed it.

The [manifest contract](../../packages/contracts/src/plugins.ts) defines the supported fields and limits. The host rejects unknown fields and unsupported API versions on install. [Oh My Pi](../../plugins/oh-my-pi/t3-plugin.json) is an example of a provider, and [Git history](../../plugins/git-history/t3-plugin.json) shows how a panel requests data from the host.

## Style a plugin panel

A static HTML entry in `contributes.panels` can include a `css` string of up to 4,096 characters.

```json
{
  "id": "overview",
  "name": "Overview",
  "html": "<section><h1>Overview</h1><p>Ready for review</p></section>",
  "css": "section { border: 1px solid CanvasText; padding: 1rem; }"
}
```

After enabling the plugin, turn on its **Custom CSS** switch under **Plugin appearance on this device** in Plugins settings. The same switch restores the panel's standard styling. The style applies inside the sandboxed panel on web and desktop. Imports and other resource loads are blocked. The app theme and Settings stay outside the panel.

## Connect a forge or issue tracker

An environment can use a read-only adapter for a private forge or standalone issue tracker. The adapter runs at an HTTPS endpoint you control. Declare it under `contributes.sourceControl` or `contributes.issueTracker` with the `t3-read-v1` protocol. For a forge, set `remoteHost` to the hostname used in Git remotes. For an issue tracker, set `scopeNoun` and `credentialLabel` to the terms your service uses in its account setup.

The host sends a JSON POST with `version: 1`, an `operation`, and an `input` object. Return the JSON value for that operation directly. Forge reads use anonymous requests. Issue tracker requests use the credential for the selected account at the declared endpoint. The [protocol fixture](../../apps/server/src/plugins/PluginSourceControl.test.ts) includes working request and response examples.

## Connect a device or secret service

A device plugin declares an Expo or Simlock device host. A secret plugin declares a 1Password provider. The operator binds the plugin and contribution IDs to a host configuration in the environment's settings file. Both the binding and an enabled plugin are required. Pool credentials use secret references. The [binding definitions](../../packages/contracts/src/pluginBackends.ts) and [example settings](../../apps/server/src/plugins/pluginBackends.test.ts) show the required fields.

## Choose how a plugin runs

| What you want to add                       | Where to start                                                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A coding agent                             | Declare the host executable and its ACP arguments in [a provider manifest](../../plugins/deepseek-harness/t3-plugin.json). T3 uses the existing ACP adapter for sessions, model discovery, and the capabilities the agent advertises. |
| Commands, shortcuts, or a panel            | Use [presentation contributions](../../packages/contracts/src/pluginPresentation.ts). A command inserts a draft. A panel can show static HTML or request a supported data source for the active thread.                               |
| File previews, settings, or thread details | Use the [view contributions](../../packages/contracts/src/pluginViews.ts) to map a file extension to a viewer, declare a device preference, or show existing thread metadata.                                                         |
| Themes and fonts                           | Supply [appearance preferences](../../packages/contracts/src/pluginPreferences.ts). The user chooses which palette or font to apply on each device.                                                                                   |
| Project or thread records                  | Declare a collection with its fields and scope. [Task goals](../../plugins/task-goal-tools/t3-plugin.json) also opts into thread-scoped agent tools.                                                                                  |
| External notifications                     | Install a trusted host worker. The [Teams and Discord bridge](../../plugins/teams-discord-bridge/README.md) subscribes to thread milestones and manages its own service connections.                                                  |
| Local inference                            | Run an OpenAI-compatible gateway and bind its endpoint on the server. [Local Inference](../../plugins/local-inference/README.md) documents provider setup, permissions, and status reporting.                                         |
