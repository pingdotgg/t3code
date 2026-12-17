# T-Infinity

Multiplayer T3 fork without sub sharing

**Unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code).** Independent of T3 Tools, Inc., which does not maintain or endorse this project.

## Development status

The first prototype separates a shared conversation from each participant's local agent. Two people can take turns with the same visible history in a test. Each turn uses only the sender's local runner. Receiving a teammate's messages never starts an agent.

This is an in-memory prototype. The app does not yet connect teammates or enforce separate subscriptions. Existing remote access can grant control of the host's agents. Do not use it to give a teammate access to your personal subscription.

## Try the isolation tests

With [Vite+](https://viteplus.dev/) installed, run these commands from the repository root.

```sh
vp i
vp test run packages/shared/src/sharedConversation.test.ts
```

The source is [MIT licensed](LICENSE). Upstream marks remain subject to the [branding policy](TRADEMARK.md). This repository has no T-Infinity binary release yet.
