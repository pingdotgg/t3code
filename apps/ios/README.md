# T3 Code for iOS

This Swift and UIKit prototype installs as **T3 Native** alongside the released app. It runs on iOS 18 or later. It uses the same server protocol and Ghostty terminal renderer as the [existing mobile app](../mobile). It runs without Metro.

## Run it

1. Open [T3Code.xcodeproj](T3Code.xcodeproj) in Xcode 26 or later. Let Swift Package Manager resolve the pinned packages.
2. Choose a scheme and destination.
   - **Simulator** — Use **T3Code** on Apple silicon.
   - **iPhone, simplest setup** — Use **T3CodePersonal**. Select your team under **Signing & Capabilities** on the matching target. If the bundle ID is unavailable, choose a unique one. This scheme omits the share extension and needs no App Group.
   - **iPhone with the share sheet** — Use **T3Code**. Select your team on both **T3Code** and **ShareExtension**. Use an app bundle ID your team owns and append `.share` for the extension. Set the `T3_SHARE_GROUP` build setting on both targets to the same registered App Group. Check that both signing profiles include it. The two schemes use the same app ID by default and replace each other.
3. Press Command-R. Run uses Release for scrolling performance. For breakpoints, change **Run → Build Configuration** to **Debug** and enable **Debug executable** in the scheme.
4. On the desktop host, open **Settings → Sharing & access**, sign in and enable **T3 Connect**. For a CLI host, run `t3 up` and follow the sign-in link. Keep the host running.
5. On your iPhone, tap **Sign in with T3 Connect**. Use the same account and select the host. If the host requests approval, compare the code in **Sharing & access** and approve the device there. You can also select **Pair with a link** and paste a fresh link from the host.

The prototype uses the T3 Connect service and the [development mobile callback](../../docs/operations/02_connect-setup.md). The system browser handles sign-in. The full account callback still needs verification with a real account.

## Try the app

- Tap Compose and choose a project, or **No project** on supported hosts. Choose a model. The app creates the thread when you send the first message. If the connection drops during a send, tap Send again to check whether it arrived.
- You can keep several drafts in one project. Open Compose from the thread list and select a draft to continue, or select a project to start another. Swipe left on a closed draft to discard it. Resolve an unconfirmed send first.
- To reuse a checkout, choose **New thread in same checkout** from the conversation menu. To keep the history through a particular reply, hold the reply and choose **Fork from this response** when available.
- Scroll up during a reply to pause automatic following. Earlier messages load as you approach the top. If a group of steps grows, you can keep reading or selecting text in the open step. Tap the status bar to reach the top of the loaded messages. Tap the down arrow to follow new replies. The app remembers your line when you leave, unfold the phone or change the text size.
- Tap a conversation title or press Command-J to jump to one of your messages. A distant search result or saved position can open before the intervening messages load. Tap **Load missing messages** in the conversation or message list to fill the gap. Tap **Load more steps** to read work the server left out of a long run.
- Tap a sender’s linked name to open the source conversation. If the thread has a goal, tap its status above the composer to read it. Supported providers also let you resume or clear it without replacing your draft.
- During a turn, hold Send to choose **Queue next** or **Steer now**. Set the default and the hardware Return key in **Settings → Chat input**. Tap the queue to edit or remove a message.
- In **Settings → Appearance**, adjust text, code and terminal sizes. Choose **Zen** to hide intermediate replies and tool steps. Find can still reveal a hidden result.
- Select text and tap **Quote** to insert it at the cursor. Large pastes can become text attachments when the server supports file uploads.
- With the share extension, select **T3 Native** in another app’s share sheet and tap **Save**. Open the app and choose a project or an existing conversation. Check the draft and tap Send when ready. To return later, open **Shared items** from the thread list title or the command palette. You can discard a saved item there. Pending items stay on the device across machine changes and sign-out.
- Use the command button or Command-K to search threads, messages, projects and actions. Start with `>` to show only commands. A message result opens Find at the match.
- Tap the title above the thread list for **All machines**, **Open T3 Code link**, and **Customize toolbar**. Review a linked prompt before adding it to a draft.
- Use the filter button to arrange threads, change grouping or select several threads. Undo appears at the bottom after a change.
- Open the right sidebar button in a conversation for files, Git changes, the terminal, the browser, agents and devices already open in the thread. Switch tools along the bottom to keep your place in each one. Tap the active tool again to return to its first screen.
- Use the ellipsis for thread settings, sharing and related threads. On a narrow screen, Back returns to the parent. On a wide screen, open a linked thread or side chat beside the parent. Each chat keeps its draft and reading position. If you fold the phone or rotate to a narrower window, the open side chat or tool moves into a sheet. Widen the window to put it back beside the conversation.
- Follow a link to another saved machine from a chat. Close the sheet or press Command-W to return. Selecting a machine in Settings switches the main workspace.
- Open **Usage** to compare cost or tokens by provider. Drag across the chart to inspect a day or hour. Tap the selected bar or the close button beside the total to see the full range.
- Tap an attached image to zoom or swipe through the other images in that message. HTML results can run offline in a separate viewer. MCP apps ask before opening external links, calling tools or sending messages.
- Save filters for pull requests and issues by project. In a review, open a guide, mark files as viewed or select a range of changed lines for a comment. Start a linked conversation from the review. If you choose a pull request checkout, the app prepares it when you send.
- On supported hosts, **Triage an issue** opens a diagnostic draft in **No project**. Review the draft before sending.

In **Settings → Server settings → Providers and limits**, select a provider to manage its account when the host supports it. Claude accounts use a folder where you have already signed in on the host.

Open **Settings → This device** to check the connection, change the app language or clear offline previews without removing drafts. **Diagnostics** shows the exact report before you copy or share it. You can include server resource use if your connection allows it. Use Settings to switch servers. Swipe left on a server to remove its local sessions, drafts, reading positions and cached previews. Recent conversations can include sensitive text. iOS can evict the preview cache.

## Layout and scope

The sidebar, conversation and inspector adapt to the available width. Build with the iOS 27.1 SDK or later for the iPhone Duo hinge and reserved region APIs. Earlier SDKs compile the adaptive split view without those APIs. Test folding, keyboard placement and frame pacing on hardware before release.

Camera capture, voice input, push notifications, Live Activities and widgets are outside this prototype. Saved review views stay on this device. MCP apps open full screen. Viewing attachments from a linked machine requires a saved connection to that machine. The existing app still ships for iOS and Android. Both iOS clients share the native terminal and its text selection sheet.

## Verify changes

Run the **T3Code** tests with Command-U. For an optimized scrolling run, use a simulator ID from Xcode.

```sh
xcodebuild -project T3Code.xcodeproj -scheme T3Code \
  -destination "platform=iOS Simulator,id=$SIMULATOR_ID" \
  -configuration Release ENABLE_TESTABILITY=YES \
  -parallel-testing-enabled NO -only-testing:T3CodeTests/ScrollPerformanceTests test
```

The tests exercise scrolling during streaming, loading older pages, a growing Swift code block, tool updates and gap filling in a 20,000-item conversation, and width changes. They record main-thread CPU time, elapsed time and display-link intervals separately. Use Instruments on a phone to measure presented frames.

Two tests need an isolated loopback server and a simulator with no saved servers. Run each separately with a fresh one-use `T3_IOS_TEST_PAIRING_URL` in the test environment. Keep pairing links out of shared schemes.

`WorkspaceIntegrationTests` also needs `T3_IOS_TEST_PROJECT`, an absolute directory on the server, and Replay (dev). It creates a project if needed, sends two turns and checks that a fork from the first reply excludes the second turn. On iOS 26 or later it sends a turn in a side chat, imports a shared draft and checks that the draft survives rotation and folding. The test report includes images at 390 and 960 points wide.

The Xcode project tracks the source and test folders automatically. Run `xcodegen generate` in this directory if you change [project.yml](project.yml).
