# Hermes Agent

Install [Hermes Agent](https://hermes-agent.nousresearch.com/docs/getting-started/installation)
on the T3 Code server's machine, then enable the [ACP extra](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp).
Run `hermes acp --check` on that machine before enabling the plugin. The
ACP launch was verified with [Hermes v0.23.5](https://github.com/NousResearch/hermes-agent/releases/tag/v0.23.5).

The provider uses the official `hermes acp` command and the models and
credentials configured in Hermes. Earlier Hermes provider integrations were
explored by [joeynyc/t3code](https://github.com/joeynyc/t3code/commit/9ff2d8e8f6ae2d698d75707e04e46f809f4ba400)
and [eimexdev/t3code](https://github.com/eimexdev/t3code/commit/566b96392415e903644b2dfec528010334dbf13b).
