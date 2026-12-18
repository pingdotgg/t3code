# T-Infinity

Multiplayer T3 fork without sub sharing

**Unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code).** Independent of T3 Tools, Inc., which does not maintain or endorse this project.

## Windows desktop app

Run the unsigned `T-Infinity-<version>-x64.exe` installer. Open **T-Infinity** from the Start menu or desktop. The Electron app runs its own local server and uses `%USERPROFILE%\.t-infinity` for its data. Your existing T3 Code projects and browser launcher profile stay separate.

To build the desktop installer from a configured development checkout, run `vp run dist:desktop:win:x64`.

## Optional browser launcher

Install Git for Windows and Node.js with npm. Run the unsigned T-Infinity installer, then start T-Infinity from the Start menu. The first launch needs internet access and can take several minutes. Keep the terminal open and use your own pairing URL in Chrome or Edge. Keep projects outside the app directory. Upgrades replace that directory. The profile in `%LOCALAPPDATA%\T-Infinity\profile` survives upgrades and uninstall.

To build the installer on Windows with 7-Zip on PATH, run `powershell.exe -NoProfile -File packaging/windows/build.ps1` in the checkout. The output is `.t3\winpkg\T-Infinity-Setup.exe`.

## Start the browser version from source

Everyone runs their own copy of T-Infinity. On Windows, install [Git](https://git-scm.com/download/win) and [Node.js with npm](https://nodejs.org/), then run this in PowerShell once.

```powershell
git clone -c core.longpaths=true https://github.com/Gorskiz/T-Infinity.git
cd T-Infinity
& ".\Start T-Infinity.cmd"
```

For later sessions, double-click **Start T-Infinity.cmd**. It installs the pinned tools locally and uses a separate profile under `.t3/multiplayer-dev`. Keep the terminal open. On other platforms, follow [development setup](docs/operations/00_development.md) in this fork and run `vp run dev --no-seed --home-dir .t3/multiplayer-dev`.

Open **your own** terminal's pairing URL in Chrome or Edge. Keep that URL private. Each person opens a local project and thread, then selects **Multiplayer** in the chat header. The projects can have different names and paths. Use your own provider login when sending a prompt.

### Direct invite

Open **Multiplayer** on both computers. For different networks, both people can enable Google STUN before creating or joining. This contacts Google to discover public network addresses. No relay server is configured.

1. The host selects **Create invite** and privately sends the code to one teammate. For a read-only chat invite, check **Viewer** first.
2. The teammate pastes it into **Paste invite**, selects **Join room**, and sends the reply code back.
3. The host pastes the reply and selects **Connect**. Check the participant count. Host and editors can enter display names and post. Viewers can read new posts.
4. For each additional person, choose their role and select **Invite another person**. Repeat the exchange with a fresh code. The host can **Remove** one participant or **Leave room** to end the session for everyone.

The host relays new posts to everyone connected. Late arrivals receive no earlier messages. Names are self-reported. Use the participant number assigned during the exchange to distinguish people. Test with a short message before sharing any files. Removing someone stops future access and cannot recall anything they already received.

Use a trusted private channel for the exchange. Codes include network information. Pending invitations expire after five minutes. Direct rooms belong to the project and environment in this window. Switch threads freely. While you work in another project, the room stays connected in the background. Return to any thread in the original project to manage it, or use **Leave rooms in other projects**. Both computers need the updated fork. Brief network interruptions show **Reconnecting…**. If WebRTC recovers within 45 seconds, the room resumes automatically. Without a saved connection, a longer outage or reload requires a fresh invite. Direct chat keeps up to 80 posts in memory and never writes to a room folder. Some networks block peer connections. Try a shared private network or the folder option below.

### Remember a connection

Each browser creates a WebRTC certificate per project. The codes beside member numbers are abbreviated device fingerprints. Compare them over a trusted channel. They identify browser keys. Names are self-reported. An ellipsis signals typing in room chat. Draft text stays local.

For reconnection, run a private signaling relay reachable by both browsers. The relay exchanges network details. It never carries chat or footage and cannot bypass networks that block peer connections. After setup, run this in the checkout or installed app folder, substituting the machine’s private address.

```powershell
& ".\.t3\tools-26.14.0-12.26.0\node_modules\node\bin\node.exe" apps/server/scripts/room-relay.ts --host 100.64.0.10 --port 14567
```

After the first invite, select the participant. Both people open **Saved connections**, enter the same relay address such as `ws://100.64.0.10:14567`, and select **Save connection**. Use plain WebSockets only on trusted private networks. HTTPS clients need a private TLS proxy with `wss://`. Keep the relay and T3 server off the public internet.

With the relay running, dropped connections retry automatically. After leaving or restarting, both people select **Reconnect**. The original certificate and host-assigned role apply. Files and sync require fresh approval. **Forget** disconnects and removes the local pairing. Removing a member forgets their pairing on the host. If a certificate expires or you change browser or origin, forget the old connection and exchange fresh codes.

### Work with your own agents in one conversation

Update every participant to the same version before exchanging codes. In a connected project, expand **Shared conversation** above the composer. In an existing local thread, check **Share my next prompt and live reply with everyone** before sending. This applies once to an acknowledged foreground turn. You can also send privately and share afterward. Select **Review latest turn**, inspect the text, then **Share this turn**. You can do this while the agent is answering. Multiple people can share different replies at once.

Sharing covers one prompt and its assistant text. It excludes attachment files, tool events and other turns. Check for sensitive details in the text itself. New reply text is shared automatically until the turn ends, you stop sharing or you switch threads. **Stop sharing turn** leaves your local agent running. Prompts over 8,192 characters cannot be shared. Long replies are truncated. Anyone joining during a live reply may see the full text of that turn on the next update.

Use **Quote in draft** for one post or **Quote recent conversation in draft** for up to eight recent posts. Check the draft before sending. Only you can send it to your agent. This is a shared feed across local threads. Provider sessions and their private context stay separate. Closing the host window ends the live room. In an existing local thread, **Load and save history on this server** restores up to 80 posts from the same host and saves further updates for this connection. The archive is available to people with project read access on that server. It is never broadcast to new arrivals. **Stop saving** keeps the archive. **Delete saved history** removes it. Deleting a project also clears its archive.

### Share a project in direct chat

The host selects an editor by number. Each editor connects only to the host. File sharing, sync and render requests use that individual connection. Switching the selected editor leaves other shares running. For a first test, have the person with the footage host the room and share a folder containing one expendable clip. Keep two-way sync off for the originals.

Either side of an editor connection can select **Share project folder** in Chrome or Edge. Choose a dedicated folder containing only material you want to share, check the name, then select **Share read-only**. Closing the dialog or changing projects leaves sharing active.

The other person selects **Browse files**. Opening a directory lists its contents. Clicking a file requests its first 32 KB for text preview. **Save as** streams the selected file to a locally chosen destination. Transfers request up to eight chunks at once. Select an MP4, WebM, M4V or MOV file to open the video player. It requests ranges from the other machine as you play or seek, without saving the whole file. Playback requires a supported browser codec and service workers on localhost or HTTPS. If the file changes, reopen it. Keep the dialog open while saving. **Refresh** requests the current directory again.

To work with your own agent, open a thread on your own machine, connect to the room and check the files you trust. Selections carry across subfolders. Choose **Add as project**. T-Infinity creates a new project in your sidebar with the selected files under `shared/`. Open a thread there to use your configured provider. The room remains in the original project. Your project remains editable offline and changes stay on your machine. Each import creates a separate project. Both clients and your server need the updated fork. Imports support 100 files, 4 MiB each and 16 MiB total. Use **Save as** for larger footage.

**Stop sharing** revokes access for future reads. The peer may keep data already received. Hidden entries, dependencies and some common credential filenames are filtered, but ordinary files may contain secrets. Check all subfolders before sharing. Access does not include a remote shell, an agent, a writable mount or automatic project sync.

### Edit a shared video with your session agent

Open the streamed clip from a local project thread and choose **Edit with agent**. Keep the player open while it samples nine frames. T-Infinity attaches a timestamped contact sheet and render instructions to your draft. Add a brief such as “Make a muted vertical cut of the product reveal from 12 to 20 seconds.” Review and send it to your own agent. Your provider receives the sampled images and prompt. The agent sees stills, without audio or continuous motion.

Use a vision-capable agent with T3 tools in an existing local thread. The agent can call `t3_media_status` and `t3_media_request_render` with a ten-minute ticket bound to this thread. The ticket authorizes one edit request. Retrying the same request does not create a second job. The footage owner must approve. Keep the room connected. Ask your agent to check status again if its turn finished before approval.

### Edit and render a shared video manually

Both computers need the updated fork. Open a shared video in Chrome or Edge, pause at each cut point and choose **Mark in** and **Mark out**, or enter seconds. Select a center crop and optionally mute the clip. **Request render** sends the edit settings to the computer sharing the original. When the footage owner renders, only the preview needs to stream to the editor.

T-Infinity prefers to render where the footage lives. If the owner cannot encode VP9, or that browser tab is busy exporting and the file is at most 128 MiB, it can suggest the editor’s browser when supported. The owner can also select **Render on the editor’s computer**. The owner approves, then the editor picks a local destination. Range reads can transfer the entire source depending on the clip and codec. Placement does not measure GPU speed.

For an owner-side export, the host opens **Multiplayer**, reviews the filename, time range, framing and audio choice, then selects **Render and save as…** and chooses a new file. Keep both windows connected. Either person can cancel. To share the finished clip, save it in the shared folder and have the editor refresh the listing.

Each request exports one continuous section up to an hour long. Output is WebM with VP9 video at 1280×720, 720×1280 or 720×720 and Opus audio when present and enabled. The rendering browser must support decoding the original and encoding the output. The original cannot be selected as the output.

### Two-way sync

In your connected room, select **Sync folder** on both machines. Choose a dedicated folder on each side, such as the originals and the imported project's `shared/` folder. Review the folder name and confirm **Start two-way sync**. Both people can add and overwrite files. Only choose folders where all existing and future eligible files are safe to share.

Sync includes TXT, MD, SRT, VTT and CSV files up to 4 MiB each, with at most 20 files across the two folders. It scans up to 1,000 entries and seven subfolder levels. Hidden and filtered names are skipped. Matching paths must have identical contents at startup. Files present on just one side are copied to the other, including when restarting after a deletion. New files and saved edits transfer automatically. A deletion, rename, conflict or exceeded limit can pause sync. No deletion is sent to the other machine.

### Sync individual files

In Chrome or Edge, both people select **Choose files to sync**. One selects the originals, the other selects their copies under `shared/`. Review the files and select **Start two-way sync** on each machine. Grant write access only for files you trust your teammate to replace. This permission is separate from read-only folder sharing.

Select up to 20 existing files with distinct filenames, each at most 4 MiB. Names and bytes must match on both sides to begin. Saved changes from either person or their local agent are checked about every 1.2 seconds. Closing the dialog keeps sync running. **Stop sync** or leaving the room ends it. New files, deletions, renames and unsaved editor changes do not propagate.

If sync pauses, keep both versions, compare and reconcile them manually, then select matching files again. Changes are checked before replacing each file, but an external editor can still save during the final replacement. Keep backups. There is no automatic merge or offline queue.

### Folder room

Choose the same private synced folder as your teammate. Enter a display name and post a message. The open room follows the latest 80 posts. Rejoin after changing threads or reloading.

**Review latest reply** copies a short assistant response into the room editor for you to edit before posting. **Quote in draft** inserts a room message into the current local composer. Review the draft and selected provider before sending. Room messages never start an agent.

## Join from the terminal

Open the T-Infinity checkout in your own T3 terminal. Both people need a local checkout, Node 24.13.1 or newer in the 24 series, and [Vite+](https://viteplus.dev/). Run `vp i` once in each checkout.

Create an empty, private folder outside the checkout and give only your teammate read and write access. A shared drive or synced folder works. You each use the path to that same folder on your own computer. Only conversation files need to sync.

```powershell
node scripts/multiplayer.ts join --room "Z:\Team\Edit" --author Alice
```

Your teammate runs the command with their own name and folder path. To try it alone, open two terminals and use the same folder with different names.

| Type in the room                       | Result                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------- |
| Any ordinary message                   | Post it to the room without calling a model                                     |
| `/ask Suggest three titles`            | Run your local Codex with just that request and share the prompt and reply      |
| `/context Which title fits our brief?` | Include up to 12 recent entries, capped at 24,000 characters, with your request |
| `/quit`                                | Leave the room                                                                  |

Sign in to Codex separately on each machine before using the AI commands. Use `--codex` with an absolute path to a native executable if needed. Requests run in a temporary directory with a read-only sandbox. They have no project folder attached. If the runner fails, the request stays out of the room. Incoming messages never launch a runner.

To read without posting, substitute `watch` or `history` for `join` and omit `--author`. Watch refreshes every second. Folder sync adds its own delay.

## Trust and limitations

Folder rooms rely on folder permissions. Messages are plaintext. Everyone with write access can change history or impersonate a display name. Use only with trusted teammates. Review the conversation before using `/context`, which sends recent messages to your provider. Revoke access through the folder owner. Copies already synced may remain.

Existing T3 remote controls are unchanged. Do not pair someone to your agent host for this feature. Room invites never grant access to another person’s provider session. Text edits sync on save. There is no character-by-character collaborative editor.

The source is [MIT licensed](LICENSE). Upstream marks remain subject to the [branding policy](TRADEMARK.md). This repository has no T-Infinity binary release yet.
