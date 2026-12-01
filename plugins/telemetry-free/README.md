# Telemetry-free mode

In **Settings → Plugins**, install and enable **Telemetry-free mode** on the environment you own. You can also install this directory as a local plugin. The setting takes effect on that server without a restart. Disable or remove the plugin to return to that server's existing environment and managed-policy settings.

While enabled, the server stops recording and sending built-in product analytics and exporting new T3 Connect broker traces. An upload already in progress can finish. Data buffered before opt-out follows the normal flush schedule and can still be sent if you disable the plugin before the next flush.

Local diagnostics and configured OTLP exporters continue to run. Connected clients have their own diagnostics settings. The plugin does not suppress provider telemetry or disable T3 Connect activity publishing. See [T3 Code telemetry settings](../../docs/user/telemetry.md) for those controls.

## Source

The [M3 Code README](https://github.com/MiaAI-Lab/m3code/blob/b04a1049af3a1d33ac37f7da6d01d90894575278/README.md) describes deleting telemetry and its install identifiers. [T4 Code](https://github.com/imetn/t4code/commit/423d89db8d3c409139c0e4dc53a77a0baf77cb46) and [P3 Code](https://github.com/vincent-design-for-me/p3code/commit/7811c1bb46916958ebbc3829923f9926bd0f1498) also strip their telemetry and tracing paths. This port uses a per-environment runtime opt-out.
