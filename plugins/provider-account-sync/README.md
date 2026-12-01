# Provider account sync

Install and enable this plugin on both the source and destination environments.
In **Settings → Plugins** on the source, select a provider account and
destination, then copy it. Both environments require provider management and
environment maintenance access. The destination creates the account disabled.

The copy includes the driver, account name, custom models, registry agent ID
and references to credential
variables such as `OPENROUTER_API_KEY`. Configure the referenced secret
provider on the destination first. Sign-in sessions, literal keys, executable
paths and home directories stay on their original machines. Existing destination
accounts are kept as-is.

Based on the [transfer service](https://github.com/ScriptedAlchemy/t3code/commit/7af266438174ca11867fb34dad87e006c98755a1)
and [account sync settings](https://github.com/ScriptedAlchemy/t3code/commit/1348bcd9cbb287c340df45af6c16a18465b76865)
in the fork.
