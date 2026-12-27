# Agent playbook: switch an existing T3 Code to Better T3

For a coding agent installing Better T3, this fork's unofficial frontend, on a computer that already
runs the T3 Code desktop app. One step at the end needs the person: an agent can't click the app's
trust dialog.

- **On a Mac**, follow [Install](#install). A script does the work, and Better T3 updates itself.
- **On Windows or Linux**, follow [Windows and Linux](#windows-and-linux). There is no installer yet,
  so you place the files yourself, and updates are manual.

Check the system you are running on first. The files must be on the computer that shows the T3 Code
window. If you run somewhere else, such as a remote server or WSL, stop and tell the person.

> **What this changes.** Only the UI that the T3 Code desktop app loads. The app, its server, the
> threads, settings and running agents stay as they are. The switch reloads the window, so ask
> the person to send any unsent message first. One menu item undoes it.

## Install

This part is for macOS only. Don't use `sudo`, and never edit `~/.t3/userdata`, the app's live database and settings.

1. Run this. It needs T3 Code (Nightly) and nothing else:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/paolo-auletta/better-t3/my-frontend/scripts/custom-frontend/get.sh | bash
   ```

   It installs one folder, `~/Library/Application Support/T3 Code Custom Frontend`, plus a small
   background helper, run by T3 Code's own runtime, and the `~/.local/bin/t3-frontend` command. If a
   step fails, stop and report the error with the fix it printed. If it says that T3 Code already
   uses Better T3, you are done.

2. If it says it installed Better T3 for an earlier T3 Code, that is fine: the build for this version
   isn't out yet, and it follows by itself. Continue.

3. The folder is on the person's clipboard. Send them exactly this:

   > In T3 Code, choose **View → Use Custom Frontend…**, press **⌘V** to paste
   > `~/Library/Application Support/T3 Code Custom Frontend/frontend` and choose **Trust and Use**. The window reloads into Better T3. From then on it updates
   > itself, which means trusting future versions too. `~/.local/bin/t3-frontend auto-update off`
   > turns that off.

4. Check with `~/.local/bin/t3-frontend status`, and ask the person whether they see it.

## Windows and Linux

These steps haven't been tested on a Windows or Linux computer yet, so tell the person that before you
start. Don't run `get.sh` or `setup.sh`: they are for macOS only. Don't use `sudo` or an administrator
shell, and never edit `~/.t3/userdata`. If a step fails, stop and report the exact error.

1. Ask the person for the version in **About T3 Code**. It must be T3 Code (Nightly).

2. Download `https://github.com/paolo-auletta/better-t3/releases/latest/download/latest.json`. Its
   `payload` is a string of JSON. Parse it and read `appVersion` and `complete`. If `appVersion` is
   newer than the person's version, ask them to update T3 Code first. If theirs is newer, continue,
   but tell them this build was made for an earlier version.

3. Download `https://github.com/paolo-auletta/better-t3/releases/latest/download/<complete.name>`
   into a new temporary folder. Check that its SHA-256 equals `complete.sha256`, with `sha256sum` on
   Linux or `Get-FileHash` in PowerShell. If it differs, delete it and stop.

4. Unpack it there with `tar -xf <file>`. If `tar` on Windows can't read `.tar.xz`, ask the person
   before installing another tool, such as 7-Zip.

5. Copy what is inside the unpacked `files` folder into this folder, creating it if needed. Copy
   `index.html` last, because T3 Code reloads when it changes. Leave out `helper`, which is for macOS.

   - Windows: `%LOCALAPPDATA%\BetterT3\frontend`
   - Linux: `~/.local/share/better-t3/frontend`

6. Check that `index.html` is directly inside that folder, then delete the temporary folder. Send the
   person this, with the full path written out:

   > In T3 Code, choose **View → Use Custom Frontend…** (tap **Alt** if you don't see the menu), paste
   > `<full path>` and choose **Trust and Use**. The window reloads into Better T3.

**What is different from the Mac:** no automatic updates, no shortcut to switch frontends, and no
GitHub calendar in the sidebar. To update, for example after T3 Code updates, repeat these steps with
the same folder. To remove it, choose **View → Restore Bundled Frontend**, then delete the folder.

## How it stays up to date

This and everything below is for macOS. The helper notices a T3 Code update within seconds and asks GitHub for a build every 10 minutes. It
installs only a build signed by the maintainer and made for exactly the installed version. Files that
are the same in T3 Code are copied from the app, so downloads stay small.

- **T3 Code updated, and the build is already out:** it installs within seconds.
- **No build for this version yet:** the Better T3 in place stays on, even though it was made for the
  version before. A new install starts with that one too. If it misbehaves, ⇧⌘F shows the standard frontend, which always matches the app.
- **A build that comes out later** waits until the person is away, since it reloads the window.
  Meanwhile a button at the bottom right of the sidebar shows what changed and installs it at once.
  So does `~/.local/bin/t3-frontend update`.
- **A download that fails or doesn't check out** changes nothing. The next check tries again.

| Symptom                                | Fix                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Still the standard frontend            | Run `~/.local/bin/t3-frontend update` to see why. Often the build for this version isn't out yet. |
| `Better T3 needs T3 Code … or newer`   | Update T3 Code (Nightly), then run the install command again.                                     |
| ⇧⌘F says the service isn't running     | Run the install command again.                                                                    |
| Blank or broken window                 | **View → Restore Bundled Frontend** always works, even when the page is stuck.                    |
| The calendar in the sidebar is missing | It needs the GitHub CLI: `brew install gh && gh auth login`.                                      |
| Anything else                          | See `~/Library/Logs/t3code-custom-frontend-service.log`.                                          |

To remove it, choose **View → Restore Bundled Frontend** in the app, then run
`~/.local/bin/t3-frontend uninstall`.

## Build from source instead

For people who want to change the code. This setup merges every T3 Code release into a checkout and
builds it on their Mac, so it needs build tools, and an agent when a merge conflicts. To move from the
downloaded one, uninstall that first.

### 0. Ground rules for the agent

- Run every command in a Bash shell on the person's Mac. Don't use `sudo`.
- Never edit `~/.t3/userdata` (the app's live database and settings). The person points the app
  at the frontend themselves, in step 4.
- If a step fails, stop and report the exact error with the fix the script printed. Don't work
  around a check: each one guards against a broken or mismatched UI.

### 1. Check what's installed

```bash
ls -d "/Applications/T3 Code (Nightly).app" "/Applications/T3 Code.app" 2>/dev/null
defaults read "/Applications/T3 Code (Nightly).app/Contents/Info" CFBundleShortVersionString
```

- This frontend follows **T3 Code (Nightly)**. If only the stable `T3 Code.app` is installed,
  tell the person to install Nightly from <https://t3.codes> and run it once, then continue.
  Don't build it against the stable app: its server is older than this frontend expects.
- If the person already uses a custom frontend (`~/Library/Application Support/T3 Code Custom
  Frontend` exists and its `config` names another repo), stop and ask before continuing. This
  setup replaces it.

### 2. Install the prerequisites the script can't install

The script checks all of these and prints the fix for anything missing. Install up front what
you can see is missing:

| Tool                                            | Check                             | Install                                                                            |
| ----------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------- |
| Xcode Command Line Tools                        | `xcode-select -p`                 | `xcode-select --install` (opens a dialog for the person)                           |
| nvm, at `~/.nvm`                                | `test -s ~/.nvm/nvm.sh`           | `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh \| bash` |
| Vite+ (`vp`)                                    | `test -f ~/.config/vite-plus/env` | `curl -fsSL https://vite.plus \| bash`                                             |
| GitHub CLI (optional, for the sidebar calendar) | `gh auth status`                  | `brew install gh && gh auth login` (interactive: the person does this)             |

The script installs the Node version the repo asks for through nvm.

### 3. Clone the fork and run the setup script

Clone outside `~/Documents`, `~/Desktop` and `~/Downloads`. Those folders make macOS ask for
permission before the background updater can open the checkout.

```bash
mkdir -p ~/Developer
git clone --branch my-frontend https://github.com/paolo-auletta/better-t3.git ~/Developer/better-t3
~/Developer/better-t3/scripts/custom-frontend/setup.sh
```

The script is safe to rerun. In order, it:

1. checks macOS, the app and its version, the Command Line Tools, nvm, Node and Vite+;
2. adds `https://github.com/pingdotgg/t3code.git` as the `upstream` remote and fetches its release
   tags;
3. refuses an app older than the fork. The fix is to update T3 Code (Nightly) and rerun;
4. runs `install.sh`, which installs two launchd agents and the `~/.local/bin/t3-frontend`
   command (the agents are described under "How it stays up to date" below);
5. merges the installed app's release tag if the app is newer than the fork, then installs
   dependencies, typechecks, builds and installs the frontend;
6. prints the folder to give the app.

The first build takes a few minutes. It logs to `~/Library/Logs/t3code-custom-frontend.log`, not
to the terminal, so run the script with a long timeout (10+ minutes) or in the background and
watch that log.

**Success looks like** the script ending with `✓ Built v<version>` and the "One step left" box.

### 4. The person points the app at the build (manual)

Send the person exactly this:

> In T3 Code, choose **View → Use Custom Frontend…**, paste
> `~/Library/Application Support/T3 Code Custom Frontend/frontend` (or use **Browse…** to pick that
> folder) and choose **Trust and Use**. The window reloads into the custom frontend.

Don't write the app's settings yourself. Trust and Use is the app's own confirmation that the
person trusts this code. It also remembers the folder.

### 5. Verify

```bash
STATE="$HOME/Library/Application Support/T3 Code Custom Frontend"
cat "$STATE/built"                       # v<installed version> <commit>
test -f "$STATE/frontend/index.html" && echo "frontend in place"
~/.local/bin/t3-frontend status          # mode custom, matching versions
launchctl print "gui/$(id -u)/local.t3code.custom-frontend.service" | grep -m1 state   # running
grep -o '"customFrontend":{[^}]*}' ~/.t3/userdata/desktop-settings.json   # read-only check after step 4
```

Then ask the person to confirm they see the custom UI. The quickest sign is the GitHub
contribution calendar at the bottom of the sidebar (if `gh` is signed in), and a count on the
sidebar toggle when threads finish while the sidebar is collapsed.

### Day-to-day

- **Switch** between this frontend and the standard one: **⇧⌘F** in the app, or
  `~/.local/bin/t3-frontend [toggle|custom|standard|status]`. It replaces the app's own ⇧⌘F.
- **How it stays up to date.** `local.t3code.custom-frontend.update` runs when the app updates,
  at login and every 10 minutes (it does nothing when nothing changed). After an app update it
  merges the new release into the checkout and rebuilds. On any failure the previous build stays
  installed and a notification says what happened. If the merge conflicts, it opens a review
  thread in T3 Code. `local.t3code.custom-frontend.service` serves the calendar data and the
  frontend switch on `127.0.0.1:5734`.
- **Pull new custom features** from the fork:
  `git -C ~/Developer/better-t3 pull --no-rebase origin my-frontend`, then
  `"$HOME/Library/Application Support/T3 Code Custom Frontend/update.sh" --force`.
- **Don't leave edits uncommitted** in the checkout. The updater postpones builds until it's
  clean.

### Troubleshooting

| Symptom                                                    | Fix                                                                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Your T3 Code (…) is older than this frontend`             | Update T3 Code (Nightly) to its latest version, then rerun `setup.sh`.                                                                                       |
| `There is no release tag v…`                               | The app is a local or preview build. Install the public Nightly.                                                                                             |
| Log says `Can't read … (allow T3 Code Frontend Updater …)` | **System Settings → Privacy & Security → Files & Folders**: allow _T3 Code Frontend Updater_, or move the clone out of `~/Documents`, then rerun `setup.sh`. |
| `Update deferred until the fork is clean`                  | Commit or stash changes in the checkout.                                                                                                                     |
| Notification "Frontend conflict with v…"                   | Open the review thread it started in T3 Code. The previous build keeps working meanwhile.                                                                    |
| Blank or broken window                                     | **View → Restore Bundled Frontend** always works, even when the page is stuck.                                                                               |
| Calendar is empty                                          | `gh auth login`. To show another account, put `T3CODE_GITHUB_LOGIN=<login>` in the checkout's `.env` and rerun `scripts/custom-frontend/install.sh`.         |

### Uninstall

1. In the app: **View → Restore Bundled Frontend**.
2. `~/Developer/better-t3/scripts/custom-frontend/uninstall.sh` removes the launchd agents,
   the build and `t3-frontend`. Delete the clone afterwards if you like.
