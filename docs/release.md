# Release notes

## 2026-12-18 · [PR #59526](https://github.com/pingdotgg/t3code/pull/59526)

Mobile refreshes the T3 Connect list when you open Environments or Add environment, so newly linked machines can appear without restarting the app. If the relay cannot list machines, the app keeps the current account’s machines visible and offers a retry. No operator action is required. The app uses the existing relay API for one refresh per opening, with no new infrastructure.
