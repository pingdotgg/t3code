# Client runtime

Put shared client behavior here. Import the narrowest subpath in
[package exports](package.json), such as `@t3tools/client-runtime/state/threads`.
There is no root or catch-all `state` export.

Apps supply platform services and render state. The runtime owns connection supervision
and [recovery](../../docs/internals/09_connection-runtime.md). For voice input, apps provide
permissions, recording and native transcription. The runtime binds preparation and
transcription to the same implementation, locale and cancellation signal.
