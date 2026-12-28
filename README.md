<p align="center">
  <img src="./.github/readme/better-t3/logo.svg" width="112" height="112" alt="" />
</p>

<h1 align="center">Better T3</h1>

<p align="center">A calmer interface for the T3 Code desktop app.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#whats-different">What's different</a> ·
  <a href="#credits">Credits</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/hero-dark.webp" />
  <img src="./.github/readme/better-t3/hero-light.webp" width="100%" alt="A finished chat in front of a dotted planet. The answer, with a poster of a full moon, is in the middle, chats are grouped by status on the left, and a card on the right shows the branch, changes and usage limits" />
</picture>

<p align="center">
  <strong>Unofficial.</strong> A personal fork based on the
  <a href="https://github.com/pingdotgg/t3code">T3 Code source code</a>.<br />
  It is not made, supported, or endorsed by T3 Tools, Inc.
</p>

Better T3 changes how the app looks and reads. The app itself, its server, your chats, and your agents stay exactly as they are, and **⇧⌘F** on a Mac, or **View → Restore Bundled Frontend** anywhere, takes you back to the standard interface.

## Install

You need [T3 Code (Nightly)](https://t3.codes/download), updated to the latest version. A custom frontend runs with your desktop permissions, so install it only if you trust this code.

On a Mac, paste this into Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/paolo-auletta/better-t3/main/scripts/custom-frontend/get.sh | bash
```

It takes a few seconds and copies a folder for you. In T3 Code, choose **View → Use Custom Frontend…**, press **⌘V**, and choose **Trust and Use**.

Or ask an agent on macOS, Windows or Linux. Paste this into a chat in T3 Code:

```text
Install Better T3 by following
https://github.com/paolo-auletta/better-t3/blob/main/docs/custom-frontend/agent-install.md
```

The installer, automatic updates, the ⇧⌘F shortcut and the GitHub calendar are macOS only for now. On Windows and Linux the agent places the files for you, and you ask it again to update. That path hasn't been tested on those systems yet.

The [install guide](./docs/custom-frontend/agent-install.md) explains what it installs and how to fix common problems.

On a Mac:

| To                           | Do this                                                                |
| ---------------------------- | ---------------------------------------------------------------------- |
| Switch between the two looks | Press **⇧⌘F**                                                          |
| Go back to the standard one  | **View → Restore Bundled Frontend**                                    |
| Update right now             | `~/.local/bin/t3-frontend update`                                      |
| Stop automatic updates       | `~/.local/bin/t3-frontend auto-update off`                             |
| Remove Better T3             | Go back to the standard one, then `~/.local/bin/t3-frontend uninstall` |

### Updates

On a Mac, Better T3 updates itself. After a T3 Code update it downloads the build made for that version, usually less than 10 MB. If that build isn't out yet, you keep the Better T3 you have until it is, and a new install starts with the previous one. New builds arrive while you are away from the Mac, so nothing reloads while you work. If you don't want to wait, press the Better T3 icon at the bottom right of the sidebar: hover it to see what changed. If something looks broken right after a T3 Code update, press **⇧⌘F** for the standard interface.

Every build is signed, and one that isn't from this repo's maintainer is refused. Still, automatic updates mean that you trust future versions of this code too. Turn them off if you would rather decide each time.

## What's different

### A sidebar sorted by what matters

Chats that need you come first, then your groups, then the ones at work, then the idle ones. Each row leads with its title, and one small mark says how it is going.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/sidebar-dark.webp" />
  <img src="./.github/readme/better-t3/sidebar-light.webp" width="100%" alt="The same chats in two sidebars. In standard T3 Code each row has the project first, then the title, then the computer. In Better T3 each row has the title first, and the rows are grouped under Needs you, Groups, Working and Idle" />
</picture>

### Point at what you mean

Press **⌥⌘C**, draw a box on a picture, a PDF, or an HTML preview, and say what you want. It goes straight into your message.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/capture-dark.webp" />
  <img src="./.github/readme/better-t3/capture-light.webp" width="100%" alt="A poster open beside a chat. A box is drawn around its small moon, with the comment: Make the moon much bigger" />
</picture>

### Drag anything into your message

If you can see it, you can drag it: a file in an answer, a chat, a subagent, a pull request, or a link. It becomes a reference the agent can follow.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/drag-dark.webp" />
  <img src="./.github/readme/better-t3/drag-light.webp" width="100%" alt="A subagent being dragged over the chat. A chip with its name is on its way, a label says Drop to add to your message, and the message already refers to a region of a picture, a file and a chat" />
</picture>

### Subagents and side chats open beside you

Click one, and it opens next to the chat you are in. Files, pictures, and documents open there too, as tabs that all look alike.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/side-dark.webp" />
  <img src="./.github/readme/better-t3/side-light.webp" width="100%" alt="A chat on the left and one of its subagents open in the side panel on the right" />
</picture>

### One answer at a time

You read the answer. Everything the agent said and did on the way there is one line above it, a click away.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/updates-dark.webp" />
  <img src="./.github/readme/better-t3/updates-light.webp" width="100%" alt="The line above an answer, opened: five short updates with their times and a command, and the final answer below" />
</picture>

### Horizon, a quiet look

Horizon is the new default theme. It is black, white and gray, so the color that is left means something. Use it light or dark, plain or with a planet behind the chat. Text is set in SF Pro on Apple devices and Inter elsewhere, code in Geist Mono. Every other theme and font is still there.

<img src="./.github/readme/better-t3/horizon.webp" width="100%" alt="A new chat on the Planet version of Horizon, split down the middle: light on the left, dark on the right" />

### Limits you can read at a glance

Each bar shows what you have left and when it resets. The thin line shows where you would be at an even pace.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/usage-dark.webp" />
  <img src="./.github/readme/better-t3/usage-light.webp" width="100%" alt="The usage page, with session and weekly limit bars made of small squares, for Claude and Codex" />
</picture>

### Quotes that stay out of the way

Quote part of an answer, add a note, and send. The quote looks the same in the chat as it did while you typed it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/quotes-dark.webp" />
  <img src="./.github/readme/better-t3/quotes-light.webp" width="100%" alt="A sent message with two quotes in purple, each followed by a short note" />
</picture>

### And the small things

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/marks-dark.webp" />
        <img src="./.github/readme/better-t3/marks-light.webp" width="100%" alt="Ten small dot marks with their names. Thinking, searching, running a command, editing and waiting are moving. Done, failed, asking you, side chat and merged back are still" />
      </picture>
      <br /><strong>One set of dot marks</strong><br />
      Each kind of work has its own mark, which moves while the agent works and settles when it is done.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/mosaic-dark.webp" />
        <img src="./.github/readme/better-t3/mosaic-light.webp" width="100%" alt="A poster of a full moon over mountains, appearing out of small squares" />
      </picture>
      <br /><strong>Pictures arrive in squares</strong><br />
      While an agent makes a picture, or one is slow to load, you see it come together.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/details-dark.webp" />
        <img src="./.github/readme/better-t3/details-light.webp" width="100%" alt="Two details cards: one for a chat with two running subagents and a side chat, and a shorter one for a chat without any" />
      </picture>
      <br /><strong>A details card that says only what matters</strong><br />
      It shows the branch, its changes and your limits, and adds one line for subagents and one for side chats when a chat has some.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/colors-dark.webp" />
        <img src="./.github/readme/better-t3/colors-light.webp" width="100%" alt="Part of an answer with three file names in blue and two subagent names in purple" />
      </picture>
      <br /><strong>Three colors for references</strong><br />
      Files are blue, conversations are purple, and tools are orange, so you can tell what a name is before you read it.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/notices-dark.webp" />
        <img src="./.github/readme/better-t3/notices-light.webp" width="100%" alt="Three pills: waiting on 2 subagents, usage limit reached with the time it resets, and branch changed with a button to restore it" />
      </picture>
      <br /><strong>One pill for everything</strong><br />
      What the agent does or waits for, a usage limit, and a changed branch take turns in the same pill, above the message box. What is behind it is one click away.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/github-dark.webp" />
        <img src="./.github/readme/better-t3/github-light.webp" width="100%" alt="A contribution calendar with a total of 1,284, above the links for settings, pull requests and usage" />
      </picture>
      <br /><strong>Your GitHub year</strong><br />
      Turn it on in Settings → Sidebar, and your contributions sit at the bottom of the sidebar with the total for the year.
    </td>
  </tr>
</table>

A few more:

- Usage opens as a full page, and you can pick your own range of dates.
- When the sidebar is closed, its button counts the chats that finished or need you.
- With T3 Code's thread groups turned on, each group folds under its name in the sidebar.
- Canceling a voice recording of 10 seconds or more asks you first.

Everything else comes from T3 Code: Claude Code, Codex, and other agents in one place, on your own subscriptions, with Git built in. The [docs](./docs/README.md) cover it.

## Change the code

To build Better T3 from your own checkout, with your own changes, use [the source setup](./docs/custom-frontend/agent-install.md#build-from-source-instead) instead.

## Contributing

If something looks wrong, press **⇧⌘F** first. If the standard interface has the same problem, read T3 Code's [CONTRIBUTING.md](./CONTRIBUTING.md) and report it [there](https://github.com/pingdotgg/t3code). If only this one has it, [open an issue here](https://github.com/paolo-auletta/better-t3/issues/new/choose), not there.

The [development runbook](./docs/operations/00_development.md#first-checkout) explains how to build from source.

## Credits

- [T3 Code](https://github.com/pingdotgg/t3code), the app this is a fork of.
- [refurnish](https://github.com/maria-rcks/refurnish) by Maria, where the status pill and most of the line icons come from (MIT).
- [Pierre's icons](https://github.com/pierrecomputer/icons), the solid ones (Apache 2.0).

## License and trademarks

The source code is licensed under the [MIT License](./LICENSE).

T3 Code, T3 Connect, T3 Tools, and their logos belong to T3 Tools, Inc. The screenshots show them only because this interface runs inside the T3 Code app, and the projects and chats in them are made up. The license covers the code, not those names and logos. See [TRADEMARK.md](./TRADEMARK.md) before you publish a fork of your own.
