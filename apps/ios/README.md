# T3 Code for iOS

This Swift and UIKit prototype installs as **T3 Native** alongside the released app. It runs on iOS 18 or later. It uses the same server protocol and Ghostty terminal renderer as the [existing mobile app](../mobile). It runs without Metro.

## Run it

If you run the server from this prototype branch, use a separate T3 home directory. This branch and main use migration 128 for different changes. Each server refuses the other database. You can connect the phone to an existing host without changing its server.

1. Open [T3Code.xcodeproj](T3Code.xcodeproj) in **Xcode 27.1 or later**. Let Swift Package Manager resolve the pinned packages. In Xcode Settings, install the separate iPhone Duo simulator runtime. For Xcode 27.2, check that `xcrun simctl list runtimes` includes `iOS-27-2-iPhone19-4`.
2. Choose a scheme and destination.
   - **Simulator** — Use **T3Code** on Apple silicon.
   - **iPhone, simplest setup** — Use **T3CodePersonal**. Select your team under **Signing & Capabilities** on the matching target. If the bundle ID is unavailable, choose a unique one. This scheme omits the share extension and needs no App Group.
   - **iPhone with the share sheet** — Use **T3Code**. Select your team on both **T3Code** and **ShareExtension**. Use an app bundle ID your team owns and append `.share` for the extension. Set the `T3_SHARE_GROUP` build setting on both targets to the same registered App Group. Check that both signing profiles include it. The two schemes use the same app ID by default and replace each other.
3. Press Command-R. Run uses Release for scrolling performance. For breakpoints, change **Run → Build Configuration** to **Debug** and enable **Debug executable** in the scheme.
4. On the desktop host, open **Settings → Sharing & access**, sign in and enable **T3 Connect**. For a CLI host, run `t3 up` and follow the sign-in link. Keep the host running.
5. On your iPhone, tap **Sign in with T3 Connect**. Use the same account. Turn on each machine you want to use. If a host requests approval, compare the code in **Sharing & access**, approve the device there and tap **Continue** on the phone. Tap **Done**. For a direct connection, choose **Pair with a link** and paste a fresh link from the host.

The prototype uses the T3 Connect service and the [development mobile callback](../../docs/operations/02_connect-setup.md). The system browser handles sign-in. The full account callback still needs verification with a real account.

## Use several machines

The app keeps enabled machines connected together. You can mix direct connections and T3 Connect. When names match, use the address or the end of the machine ID to tell them apart. A Connect machine keeps its ID when its address changes. In **Settings → Environments**, check each connection or turn it off to disconnect and keep its drafts. To add machines, use **Manage T3 Connect** or **Pair with a link**.

If your session expires and you sign in to a different account, the app asks before it removes saved T3 Connect connections. Choose **Cancel** to sign back in to the previous account and save your work. **Delete and Switch** and **Sign Out** delete local drafts, file edits and recovery copies for machines without a direct connection.

With two or more machines enabled, **All machines** combines their threads and search results. Compose groups projects and drafts by machine. Tap the list title to see one machine. Choose **All machines** to return. You can pin, snooze, settle or archive threads from the combined list. Changing the list leaves other connections open.

On an unfolded Duo or a wide iPad, open a chat. In the thread list or **All machines**, tap the split icon beside another thread. You can also hold a thread and choose **Open beside**, or press Shift-Command-O to search. The two chats can use different machines. Check the machine name beside Send.

Bend the Duo like a book to put a chat on each side of the hinge. Turn it upright to type below the fold. You can use the full width of each pane to type. In short landscape windows the controls share the text row. On the outside display, one chat fills the screen. The row below the title shows the other machine, chat and status. Tap to switch, or hold to read the full title. In short windows and when typing below the hinge, the switch moves into the title bar. Tap the chat title for thread actions and workspace tools. You can also swipe down on the second chat’s title bar to return to the first.

When you close the Duo while editing code, the app lets the editor keep focus. If the keyboard closes, tap **Show keyboard** to keep your place. Other fields dismiss the onscreen keyboard on closure. Tap the field to type again. A partial fold keeps focus. The app leaves focus alone if it detects a hardware keyboard or text that you are still composing with an input method.

On the iOS 27.2 Duo simulator, repeated folds can increase memory use even if you hide the keyboard first. One earlier fold crashed the app during a keyboard layout change. Save your work before a long session. Quit and reopen the app to release memory. In a chat, command or text attachment, tap **Done** on the keyboard to hide it and keep Find open.

Unfold in landscape to see both chats again. The app remembers the pair and the last active chat across launches when both threads are available. If you were using a tool, it returns to the chat that opened it. To end the pairing, tap a chat title and choose **Close second chat**. To keep the second conversation on its own, choose **Open in main column** from its actions.

Tap **+/−** beside the message field to review uncommitted changes. A single changed file opens directly. Reopening a working copy checks for edits. Hold **+/−** for all workspace tools. With two chats side by side, a tool opens opposite its chat. Tap the other machine’s name beside the conversation title to bring both chats back. You can also close the tool from its own pane.

Choose **Find in thread** to search a chat. The search field stays above the messages in that pane. You can review a request while Find stays open. Check the machine name before you respond. Close Find to return to the composer.

Tap a command in a paired chat to read its output in that pane. Tap **Search** or press Command-F. The field stays with the output when you fold the phone. Use the arrows to move between matches. Search options let you match case, word starts or whole words. Tap the field to edit the query. For a long query, tap **Show search text** to read it in full. You can still use the other chat. Long results open in parts. Search checks all parts. Close Find to see the part controls. **Copy** copies the full result after it loads. When the host adds output, **Refresh** keeps your place in the unchanged parts. If a refresh fails, the previous output stays visible. Refresh again before copying. Tap **Back** to return. On the cover display, tap the other machine’s name to switch panes without closing the result.

To copy a complete file, tap its name and choose **Copy All**. This also copies the original Markdown when you are reading a preview. Partial files omit this action.

To try code from a reply, open the file link or **Files**. Files with a `.ts` extension open as TypeScript. For a video with that extension, choose **Open in File Viewer**. A link highlights the line briefly. Tap **Edit** to type there, even after the highlight fades. If the keyboard closes when you fold the phone, tap **Show keyboard** below the file to keep your selection. You can also find this action in the filename menu. For an exact insertion, place the cursor and tap **Insert** above the code in the same chat. You can also hold **Copy code**. Choose **Insert at cursor**. At the start or end of a nonempty line, the app keeps the inserted block on separate lines. Check the machine, file and line in the menu. If you selected text, choose **Replace selection** to replace it. You can also drag the handle into the editor, tap **Copy code** or hold it for **Copy as Markdown**. The row above the keyboard lets you indent, wrap a selection in brackets and move the cursor. You can still scroll the reply or type in chat. The subtitle shows the machine and folder on iOS 26 and later. Tap the filename to check the checkout and file path. The menu includes **Undo**, **Redo**, **Copy Path**, **Find** and **Replace**. On wider screens you can also tap the undo and redo arrows beside **Save**. They change the file even while you type in a search field. On a narrow screen, this menu also has **Close** to return to chat. Check the machine name before you save. Switch to **Terminal** to run the project checks.

The editor keeps a protected copy as you type. After an interruption, tap **Resume editing** above the composer or see **Drafts and recovery copies** in **Files** for that checkout. The editor restores your selection and reading position. With write access, you can continue editing offline and save when the machine reconnects. For drafts from earlier builds, open the original file once and tap **Draft**. A successful first save clears the local copy. Save before you quit because the last edit may still be writing.

If the host file changed, **Save** opens a comparison in the same pane. For each change, keep your draft, take the host version, or preview both together. **Keep both** is unavailable when it could duplicate shared lines in a large change or when one side is empty. **Apply** updates your local draft. Review it and tap **Save** to write the file. You can also open **Compare with server** from the filename menu.

Before writing to the host, the app saves a protected copy of the draft and the file it read on your phone. If that fails, the host file stays unchanged. Tap the filename and choose **Save to Files** to export the draft, even when you are offline. **Save first backup to Files** exports the exact bytes from before the first write attempt. Choose **Save all copies to Files** to export the draft and each distinct version in one step. When you return, the app shows the number of exports that Files confirmed. If you cancel, the app shows **Export cancelled**. Check the exported files before you delete any local copies. Earlier backups are numbered from oldest to newest. Compare the byte counts and short hashes to tell versions apart. Recovery filenames include the hash. A text backup keeps the file type, for example `Map (backup 7f13ca049b).swift`. A copy with invalid UTF-8 ends in `.damaged`.

The app keeps the first backup, the latest distinct text and repair backups, and up to eight earlier versions. A refused write can add a version. When there is no space for another version, the app stops before it writes to the host. Export the copies you need. Choose **Delete earlier backups** to make room, then tap **Save** to try again.

The app reads the file before saving. If the connection drops during a save, tap **Save** again. After a retry or repair, the app keeps the backups. You can keep editing the same draft. If the host already has the draft, tap **Copies** to export your files or choose **Delete Recovery Copies**. Before deletion the app checks the host again. If the file changed or the check fails, the copies stay on your phone.

**Discard** can delete a local draft and its backups even when you are offline. Export any copies you need first. Removing the machine also deletes these files. Signing out of T3 Connect or changing accounts removes them for machines without a direct connection. Files you exported stay in Files.

If a write stops in the middle of a UTF-8 character, **Save** opens a repair preview on an updated host. The preview shows unreadable bytes as �. Use **Jump to change** to check each difference. Red lines show what you will remove from the server. Green lines show what you will add. Use **Save damaged file to Files** to keep the exact bytes on the host. The preview also lists any distinct backups you can export. On the repair confirmation screen, you can export your draft too. Check the machine and path, then choose **Repair** and confirm **Replace** to write your entire draft. The host checks that the bytes still match the preview. Repair is limited to complete workspace files up to 1 MiB without NUL bytes. For other files or older hosts, export the draft and inspect the host file separately.

This server saves only regular files and checks the file hash. It orders saves to the same file within one server process, including saves through hard links. The saved file must fit in 1 MiB, including any UTF-8 byte order mark. It cannot contain NUL bytes. The server checks the path and file again before writing. It writes in place to preserve links and file permissions. If a write stops early, the server checks the next bytes before it continues. It checks the whole file before it cuts off an old ending. Before it reports success, it syncs the file and checks the saved bytes and path. An interruption can leave a partial file. If that happens, keep the phone draft and compare it with the server copy. Another program can still change the file during a save. On older hosts without the hash check, choose **Save to Files** to keep the draft. **Save Anyway** can overwrite changes made after the last read. Update the host to enable the check.

## Try the app

- Tap Compose and choose a project, or **No project** on supported hosts. Choose a model. The app creates the thread when you send the first message. If the connection drops during a send, tap Send again to check whether it arrived.
- You can keep several drafts in one project. Open Compose from the thread list and select a draft to continue, or select a project to start another. Swipe left on a closed draft to discard it. Resolve an unconfirmed send first.
- To reuse a checkout, choose **New thread in same checkout** from the conversation menu. To keep the history through a particular reply, hold the reply and choose **Fork from this response** when available.
- Scroll up during a reply to pause automatic following. Earlier messages load as you approach the top. If a group of steps grows, you can keep reading or selecting text in the open step. Tap the status bar to reach the top of the loaded messages. Tap the down arrow to follow new replies. The app remembers your line when you leave, unfold the phone or change the text size.
- Tap the conversation title and choose **Your messages**, or press Command-J. On iOS 18, the title opens the list directly. A distant search result or saved position can open before the intervening messages load. Tap **Load missing messages** in the conversation or message list to fill the gap. Tap **Load more steps** to read work the server left out of a long run.
- Tap a sender’s linked name to open the source conversation. If the thread has a goal, tap its status above the composer to read it. Supported providers also let you resume or clear it without replacing your draft.
- During a turn, hold Send to choose **Queue next** or **Steer now**. Set the default and the hardware Return key in **Settings → Chat input**. Tap the queue to edit or remove a message.
- In **Settings → Appearance**, adjust text, code and terminal sizes. Choose **Zen** to hide intermediate replies and tool steps. Find can still reveal a hidden result.
- In a project file, tap the filename and choose **Find**. The search stays in the file pane when you fold. Use the arrows to move between matches. While editing, choose **Replace** to change one match. If the match is out of view after you scroll, tap **Show Match** to check it first. **Replace All** shows both strings, the search options and the match count before you confirm. To read both fields in full, open search options and tap **Show search and replacement**. Leave the replacement empty to delete the matches. You can undo the change before saving.
- Select text and tap **Quote** to insert it at the cursor. Large pastes can become text attachments when the server supports file uploads.
- Tap a text attachment in a draft or message to read it. With two chats open, the file stays in its chat’s pane. Use the arrows to read large files in parts. Each part remembers your place while the file is open. **Search** checks the whole file and shows the part that contains the match. Close Find to see the part controls again. For text over 8 MiB or an unsupported encoding, try **Open in File Viewer** if available, or use **Open or Share** to send the original file to another app.
- With the share extension, select **T3 Native** in another app’s share sheet and tap **Save**. Open the app and choose a project or an existing conversation. Check the draft and tap Send when ready. To return later, open **Shared items** from the thread list title or the command palette. You can discard a saved item there. Pending items stay on the device across machine changes and sign-out.
- Use the command button or Command-K to search threads, messages, projects and actions. Start with `>` to show only commands. A message result opens Find at the match.
- Tap the title above the thread list for **Open T3 Code link** and **Customize toolbar**. Review a linked prompt before adding it to a draft.
- In a single machine’s thread list, use the filter button to arrange threads, change grouping or select several threads. Undo appears at the bottom after a change.
- Open **Workspace tools** from the chat title or the sidebar button for files, Git changes, the terminal, the browser, agents and devices already open in the thread. Switch tools along the bottom to keep your place in each one. Tap the active tool again to return to its first screen.
- Use the ellipsis for thread settings, sharing and related threads. On a narrow screen, Back returns to the parent. On a wide screen, open a linked thread or side chat beside the parent. Each chat keeps its draft and reading position. With one chat open, tools move into a sheet when the window gets narrow.
- Follow a link to another saved machine from a chat. Close the sheet or press Command-W to return.
- Open **Usage** to compare cost or tokens by provider. Drag across the chart to inspect a day or hour. Tap the selected bar or the close button beside the total to see the full range.
- Tap an attached image to zoom or swipe through the other images in that message. HTML results can run offline in a separate viewer. MCP apps ask before opening external links, calling tools or sending messages.
- Save filters for pull requests and issues by project. In a review, open a guide, mark files as viewed or select a range of changed lines for a comment. Start a linked conversation from the review. If you choose a pull request checkout, the app prepares it when you send.
- On supported hosts, **Triage an issue** opens a diagnostic draft in **No project**. Review the draft before sending.

In **Settings → Server settings → Providers and limits**, select a provider to manage its account when the host supports it. Claude accounts use a folder where you have already signed in on the host.

Open **Settings → This device** to check the connection, change the app language or clear offline previews without removing drafts. **Diagnostics** shows the exact report before you copy or share it. You can include server resource use if your connection allows it. Swipe left on a server in Settings to remove its local sessions, drafts, recovery copies, reading positions and cached previews. Recent conversations can include sensitive text. iOS can evict the preview cache.

## Layout and scope

On iPhone Duo, the app uses the fold to place columns and keep the composer clear of the hinge and keyboard. Full-screen support requires the [iOS 27.1 SDK or later](https://developer.apple.com/iphone-duo/prepare/). Both app targets check the SDK when you archive. Xcode 26 can run local tests but omits the Duo APIs. To check a packaged build, run `plutil -extract DTSDKName raw path/to/App.app/Info.plist` and verify `iphoneos27.1` or later. Test folding, keyboard placement and frame pacing on hardware before release.

Camera capture, voice input, push notifications, Live Activities and widgets are outside this prototype. Saved review views stay on this device. MCP apps open full screen. Viewing attachments from a linked machine requires a saved connection to that machine. The existing app still ships for iOS and Android. Both iOS clients share the native terminal and its text selection sheet.

## Verify changes

Run the **T3Code** tests with Command-U. For an optimized scrolling run, use a simulator ID from Xcode.

```sh
xcodebuild -project T3Code.xcodeproj -scheme T3Code \
  -destination "platform=iOS Simulator,id=$SIMULATOR_ID" \
  -configuration Release ENABLE_TESTABILITY=YES \
  -parallel-testing-enabled NO -only-testing:T3CodeTests/ScrollPerformanceTests test
```

The tests exercise scrolling during streaming, loading older pages, two simultaneous Swift replies, tool updates and gap filling in a 20,000-item conversation, and width changes. They record main-thread CPU time, elapsed time and display-link intervals separately. Use Instruments on a phone to measure presented frames.

On the iPhone Duo simulator, open a conversation on the outer display and type a draft. Unfold, open a side chat, then bend the hinge partway. Check that both composers clear the fold. Close the phone, switch chats and reopen it. Both drafts should survive. Check a diff from each chat, return to both, then relaunch the app. Resizing a test window alone misses the navigation bar transition between displays.

The integration tests need isolated loopback servers and a simulator with no saved servers. Run each separately with a fresh one-use `T3_IOS_TEST_PAIRING_URL` in the test environment. Keep pairing links out of shared schemes.

`testHiddenMachineKeepsReceivingChanges` also needs a second server in `T3_IOS_TEST_SECOND_PAIRING_URL` and a temporary directory in `T3_IOS_TEST_PROJECT`. It creates a project on each server while the other is visible.

`testReplayConversation` also needs `T3_IOS_TEST_PROJECT`, an absolute directory on the server, and Replay (dev). It creates a project if needed, sends two turns and checks that a fork from the first reply excludes the second turn. On iOS 26 or later it sends a turn in a side chat, imports a shared draft and checks that the draft survives rotation and folding. The test report includes images at 390 and 960 points wide.

The Xcode project tracks the source and test folders automatically. Run `xcodegen generate` in this directory if you change [project.yml](project.yml).
