# LabServant

LabServant (Labs) creates and runs isolated LabServant environments on a T3 Code server. Each environment is its own checkout of the LabServant source with a copy of one client's database, a separate test database and, on a Mac with Herd, a local site such as `https://labservant.ghent.test`. It replaces LS Manager: the same environments, safety checks and commands, inside T3 Code.

## Turn it on

1. On the server that holds your checkouts, open **Settings → Labs** and turn on **LabServant**.
2. Set **Source checkout** to the LabServant checkout new environments are cloned from. It needs a `.env` that points at a database on this machine.
3. Set **Environments folder** to the folder that holds one folder per environment (LS Manager kept them next to the source checkout).

If something is wrong with a folder, the reason shows under the rows. While LabServant is off it reads nothing and runs nothing, and turning it off stops any dev stack it started.

LabServant opens as a tab in the side panel beside your chat: run **Open LabServant** from the command palette, or add the **LabServant** tab from the panel's add-tab menu. Without a chat open, it starts a new one to sit beside.

## Import from LS Manager

Quit LS Manager first; LabServant refuses to start or import while it runs.

When no environments are listed yet, the LabServant panel shows **Import from LS Manager**. It picks the newest LS Manager state file (`~/Library/Application Support/LS Manager Projects/state.json` or `…/LS Manager/state.json`) and shows how many environments and jobs it holds. If the Labs folders are still empty, **Use these folders** fills them in from what LS Manager recorded.

Run **Dry run** first. It lists any environment whose folder isn't directly inside the environments folder; fix the folders before importing. **Import** then adopts every environment as it was, with its databases, notes, pins and recent jobs, and copies LS Manager's preferences (default client, database copy, PHP version, admin user, start after create, notifications).

- LS Manager's file is only read, never changed, so you can go back to LS Manager if you need to.
- An environment whose ownership marker (`.ls-manager.json`) is missing or doesn't match imports as **Needs attention**. LabServant won't touch it until you inspect it.
- A server imports once. After that, create new environments in T3 Code.

## Work with environments

- **The panel** lists the source checkout and every environment with its branch, client and health. Pick one to see its **Health**, **Git**, **Logs** and **Settings** tabs, and use the back arrow to return to the list. **Jobs** lists recent jobs; open one to follow its steps and their output live, or stop it. Widen or maximize the panel to see the list and the picked item side by side.
- Use the **Open site** and **Log in** icons beside a ready environment to launch it directly from the list.
- At the top of a ready environment, use **Open site** to visit the site or **Log in** to open a signed login page. Both open on the Mac that runs LabServant. Choose a browser under **Preferences → Browser**. In an environment's chat, the command palette also offers to open the site in that browser.
- In a chat whose project is an environment or the source checkout, the panel opens on that checkout. Its actions menu can open the site and a login link in the chat's built-in browser, open a terminal in the checkout, start the dev stack, run tasks or artisan, run migrations, and go back to master.
- **New environment** suggests a city name and lets you choose the client database, a branch, a development or full database copy, and whether to start the dev stack. **Add as project** (on by default) adds the checkout as a T3 project when it's ready.
- **Health** checks pending migrations, migrations from other branches, recent errors, missing `.env` keys, anonymisation and Herd. Each problem has its fix in the row's menu.
- **Logs** reads `storage/logs` (and the legacy `application/logs`), filters by level, searches, follows new entries while it's open, and can clear a log.
- When a job ends you get a toast, or a desktop notification when T3 Code isn't focused (turn it off under **Preferences → Notify when a job ends**).

Remove, Reset test database and Change client discard data. They ask you to type the environment's full name (for example `labservant.ghent`) and run only from the LabServant panel. **Remove** also stops the environment's dev stack and offers to archive its T3 project.

## The `t3 labservant` command

The CLI talks to the running T3 Code server on the same machine:

```sh
t3 labservant status
t3 labservant list
t3 labservant open ghent site
t3 labservant open ghent login
t3 labservant health ghent
t3 labservant logs ghent --errors
t3 labservant test ghent tests/Feature/LoginTest.php --wait
t3 labservant test ghent --commit 1a2b3c4d --wait
t3 labservant git ghent master
t3 labservant run ghent -- route:list --path=api
t3 labservant create haarlem --client ACME --start
t3 labservant import --dry-run --from ~/Library/Application\ Support/LS\ Manager\ Projects/state.json
```

Add `--json` to any command for machine-readable output. Job commands accept `--wait` (and `--timeout SEC`) and exit with an error unless the job ends done. An environment can be named by city (`ghent`), full name (`labservant.ghent`) or id. Run `t3 labservant --help` for every command.

Destructive commands (`env … remove`, `reset-tests`, `switch-client`, and data-wiping artisan or composer scripts) are refused from the CLI: the server can't tell you apart from an agent running the same command. Run them from the LabServant panel.

## Agents

In this version agents don't get a LabServant tool server. An agent in an environment thread can drive LabServant through its shell with `t3 labservant … --json`, under the same rules as the CLI: it can inspect, test, run migrations and other non-destructive jobs, but destructive actions stay in the panel.

## Machines without Herd

On Linux, or a Mac without Herd, environments are created without a Herd site and **Health** says Herd isn't available; run the app with the dev stack instead. **Open in TablePlus** and **Show in Finder** are macOS-only and show "Not available on this machine" elsewhere.

## Good to know

- LabServant keeps its environments and jobs in `labservant/state.json` inside the server's data folder (`~/.t3/userdata` for a normal install), apart from T3 Code's own database.
- The toggle, folders and preferences live in the server's settings. A T3 Code build without LabServant drops them the next time it saves settings; your environments stay in the LabServant folder, and turning LabServant on again with the same folders brings them back.
- Only one T3 Code server can manage LabServant on a machine at a time.
