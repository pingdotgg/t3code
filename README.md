<p align="center">
  <img src="./.github/readme/better-t3/logo.svg" width="112" height="112" alt="" />
</p>

<h1 align="center">Better T3</h1>

<p align="center">A calmer interface for the T3 Code desktop app.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#whats-different">What's different</a> ·
  <a href="https://better-t3.paolo.sh/releases">What's new</a> ·
  <a href="#credits">Credits</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/hero-dark.webp" />
  <img src="./.github/readme/better-t3/hero-light.webp" width="100%" alt="A finished chat in front of a planet. The answer, with a poster of a full moon, is in the middle, chats are grouped by status on the left, and a card on the right shows the branch, changes, subagents, usage limits and how busy the computer is" />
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

Every build is signed, and one that isn't from this repo's maintainer is refused. Still, automatic updates mean that you trust future versions of this code too. Turn them off in **Settings → About** if you would rather decide each time.

[The releases page](https://better-t3.paolo.sh/releases) lists every change, newest first.

## What's different

### A sidebar sorted by what matters

Chats that need you come first, then your groups, then the ones at work, then the idle ones. Each row leads with its title, and one small mark says how it is going. If you prefer project folders, turn on **Boring sidebar** in Settings → Sidebar. Needs you and Working can stay above them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/sidebar-dark.webp" />
  <img src="./.github/readme/better-t3/sidebar-light.webp" width="100%" alt="The same chats in three sidebars. In standard T3 Code each row has the project first, then the title, then the computer. In Better T3 each row has the title first, under Needs you, Groups, Working and Idle. By folder, Needs you and Working stay on top and the other chats sit under their project" />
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
  <img src="./.github/readme/better-t3/drag-light.webp" width="100%" alt="A subagent being dragged over the chat. A chip with its name is on its way, and a label says Drop to add to your message" />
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
  <img src="./.github/readme/better-t3/updates-light.webp" width="100%" alt="The line above an answer, opened: short updates and the commands the agent ran, with the final answer below" />
</picture>

### Notes on the exact words

Select part of an answer, press **Cite**, and add a note. Do it as often as you need, then send. The quotes look the same in the chat as they did while you typed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/quotes-dark.webp" />
  <img src="./.github/readme/better-t3/quotes-light.webp" width="100%" alt="A sent message with two quotes in purple, each followed by a short note" />
</picture>

### See where your usage goes

Usage is a full page. It opens on what each day cost, or how many tokens it used, split by agent. Below the chart are the same numbers by type, by model and by day. Pick your own range of dates, or switch to shares with the **%** button.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/usage-dark.webp" />
  <img src="./.github/readme/better-t3/usage-light.webp" width="100%" alt="The Usage page: a total cost for 30 days, a bar for each day split between Claude Code and Codex, and a breakdown by model" />
</picture>

### Know when your limits run out

**Simple** shows what you have left and when it resets, with a thin line where an even pace would put you. **Detailed** draws the week so far and where it is heading.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/limits-dark.webp" />
  <img src="./.github/readme/better-t3/limits-light.webp" width="100%" alt="The Limits page in its detailed view: the weekly limit left over time for Codex and Claude, with a dashed line to the time each one runs out" />
</picture>

### The Better T3 theme, a quiet look

Better T3 is the default theme. It is black, white and gray, so the color that is left means something. Use it light or dark, plain or with a planet behind the chat. Every other T3 Code theme is still there.

<img src="./.github/readme/better-t3/horizon.webp" width="100%" alt="A new chat on the Planet version of the Better T3 theme, split down the middle: light on the left, dark on the right" />

### Settings with room to breathe

Settings is a full page, and every setting says what it does. Text is set in DM Sans and code in Geist Mono. You can switch to SF Pro on a Mac, or to any font you have installed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/settings-dark.webp" />
  <img src="./.github/readme/better-t3/settings-light.webp" width="100%" alt="The Appearance page in Settings, with pictures of the system, light and dark modes and a grid of themes, Better T3 selected" />
</picture>

### Arrange it your way

Keep pages in a rounded card, or run them to the edge. Put the page links at the bottom of the sidebar, or in a narrow column on its left.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/layout-dark.webp" />
  <img src="./.github/readme/better-t3/layout-light.webp" width="100%" alt="The Layout setting, with small pictures of its four choices: Inset or Flat pages, and links on the Left or at the Bottom" />
</picture>

### Pick the right voice model

Compare every transcription model by accuracy, speed and size in Settings → Voice, sort them, and download the one you want.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/voice-dark.webp" />
  <img src="./.github/readme/better-t3/voice-light.webp" width="100%" alt="A table of transcription models with columns for accuracy, speed and size. Three suggested ones are at the top: more accurate, recommended and faster" />
</picture>

### And the small things

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/panel-dark.webp" />
        <img src="./.github/readme/better-t3/panel-light.webp" width="100%" alt="A thread details card with the branch, its changes, two running subagents, two usage limits, and CPU, memory and disk, each with a bar and a percentage" />
      </picture>
      <br /><strong>A details card that says only what matters</strong><br />
      The branch, its changes, your limits and how busy the computer is, plus a line for subagents and side chats when a chat has some.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/colors-dark.webp" />
        <img src="./.github/readme/better-t3/colors-light.webp" width="100%" alt="A message with two chat names in purple, and an answer with two file names in blue and a skill in orange" />
      </picture>
      <br /><strong>Three colors for references</strong><br />
      Files are blue, conversations are purple, and tools are orange, so you can tell what a name is before you read it.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/pill-dark.webp" />
        <img src="./.github/readme/better-t3/pill-light.webp" width="100%" alt="The pill above the message box, opened: it lists the two subagents the chat is waiting on, how long each has worked, and a Stop button" />
      </picture>
      <br /><strong>One pill for everything</strong><br />
      What the agent does or waits for, a usage limit, and a changed branch take turns in the same pill. What is behind it is one click away.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/question-dark.webp" />
        <img src="./.github/readme/better-t3/question-light.webp" width="100%" alt="A question from the agent with two answers to choose from and a shortcut for each" />
      </picture>
      <br /><strong>Questions in the same place</strong><br />
      When the agent needs an answer, it asks right above the message box. Pick one with a click or a shortcut, or type your own.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/marks-dark.webp" />
        <img src="./.github/readme/better-t3/marks-light.webp" width="100%" alt="The Finished step marks setting: the same four steps marked with small shapes made of squares, or with line icons" />
      </picture>
      <br /><strong>Marks that move while it works</strong><br />
      Each kind of work has its own shape made of squares. Finished steps can keep it, or show an icon instead.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/picker-dark.webp" />
        <img src="./.github/readme/better-t3/picker-light.webp" width="100%" alt="The model picker, with a list of Claude models and the share of the weekly limit left beside each" />
      </picture>
      <br /><strong>Models with what you have left</strong><br />
      The picker shows how much of the limit is left beside each model. Names that don't fit slide into view.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/rail-dark.webp" />
        <img src="./.github/readme/better-t3/rail-light.webp" width="100%" alt="The page links in a narrow column at the left edge of the window, with the sidebar beside them" />
      </picture>
      <br /><strong>Page links on the left</strong><br />
      Pull requests, issues, usage and settings in a column of their own, if you like them there.
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/better-t3/github-dark.webp" />
        <img src="./.github/readme/better-t3/github-light.webp" width="100%" alt="A contribution calendar in shades of gray with a total for the year, above the page links" />
      </picture>
      <br /><strong>Your GitHub year</strong><br />
      Turn it on in Settings → Sidebar, and your contributions sit at the bottom of the sidebar.
    </td>
  </tr>
</table>

A few more:

- Charts and pictures are smooth. If you like dots, turn them on in Settings → Appearance → Dithering.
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
