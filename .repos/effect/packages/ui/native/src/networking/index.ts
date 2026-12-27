/**
 * Installs React Native's networking globals (`fetch`, `XMLHttpRequest`,
 * `WebSocket`, `URL`, `AbortController`, and related classes).
 *
 * **Details**
 *
 * Import this module for its side effects in the app's entry module when the
 * app uses `fetch`, `XMLHttpRequest` or `WebSocket` directly. It is opt-in
 * so apps that don't use them don't pay for React Native's XHR stack. For
 * `HttpClient`, provide `NativeHttpClient.layer` instead.
 *
 * **Example** (Enabling networking in the entry module)
 *
 * ```ts
 * import "@effect/ui-native/networking"
 * import { NativeApp } from "@effect/ui-native"
 * import { App } from "./App.ts"
 *
 * NativeApp.register(NativeApp.mount(App, {}))
 * ```
 *
 * @stability experimental
 * @since 4.2.0
 */
// Not a bare import: that is emitted into the declarations, where an app
// can't resolve it.
import * as setUpXHR from "react-native/Libraries/Core/setUpXHR"

void setUpXHR
