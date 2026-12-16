# What Moorage Next adds to T3 Code

Moorage Next is an unofficial fork of T3 Code. This file lists what it adds, one line each, with
the Work Item behind it where there is one and the pull request that brought it. A pull request that
adds, changes or removes a feature updates its line here. Numbers like moorage#7041 are Work Items
in Moorage, the tracker the maintainer uses; they are not public.

Products, Work and agents' Work tools need a Moorage Next server running on its own on Linux; a
desktop app's built-in server keeps neither. Unless a line says otherwise, a feature is in the web
and desktop app.

## Products and Projects

- Products and their Projects are added, renamed and removed in Settings. The Linux server keeps
  them, so every browser, desktop app and phone connected to it shows the same ones. (moorage#7009,
  [#2](https://github.com/herki18/moorage-next/pull/2),
  [#12](https://github.com/herki18/moorage-next/pull/12))
- The top bar says which Product or Project you are in and narrows the pages to it.
  (moorage#7010, [#2](https://github.com/herki18/moorage-next/pull/2))
- Pull requests and Issues show only the repositories you want to see; a fork's original starts
  hidden. The phone apps hide the original too but can't choose yet. (moorage#7011,
  [#2](https://github.com/herki18/moorage-next/pull/2))

## Work

- Work Items, Milestones and Goals are kept on Moorage Next's own server, in a shape Moorage's items
  can be copied into. New Work Items and Milestones get numbers of 10000 and up; copied ones keep
  their numbers. (moorage#7033, moorage#7047, [#13](https://github.com/herki18/moorage-next/pull/13),
  [#28](https://github.com/herki18/moorage-next/pull/28))
- A Work Item says what is happening, what it needs from you and the proof for each acceptance line,
  and shows where its thread and pull request are. (moorage#7012,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- The Work list sorts by any column and narrows to Epics, Features, Stories or Bugs, and so does a
  Milestone's list. (moorage#7041, Story 10000, [#20](https://github.com/herki18/moorage-next/pull/20),
  [#30](https://github.com/herki18/moorage-next/pull/30))
- A Milestone counts only finished items and shows the same rows as the Work list. (moorage#7019,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- A Goal page shows whether a Goal is getting better; Goals can't yet be made or measured in the
  app. (moorage#7014, [#2](https://github.com/herki18/moorage-next/pull/2))
- The phone app shows Products, Work Items and Milestones.
  ([#2](https://github.com/herki18/moorage-next/pull/2))
- A thread holds its Work Items, and each item shows its threads. (moorage#7034,
  [#14](https://github.com/herki18/moorage-next/pull/14))
- Agents read, file and update Work Items, and accept, reject or mark one Done when you ask.
  Accepting is one click, with no words needed. (moorage#7037, Story 10001,
  [#16](https://github.com/herki18/moorage-next/pull/16),
  [#31](https://github.com/herki18/moorage-next/pull/31))
- An agent plans an Epic or a Feature with the items under it. You or an agent can move a Story or
  Bug under another Feature, or a Feature under an Epic, after it is filed. (Story 10000,
  [#30](https://github.com/herki18/moorage-next/pull/30))
- Every agent with the Work tools gets the rules, and names items like Bug 233 so they show as
  chips. (moorage#7042, [#22](https://github.com/herki18/moorage-next/pull/22))
- A Work Item or artifact named in a thread shows as a chip, and one click opens it on the right.
  (moorage#7042, [#21](https://github.com/herki18/moorage-next/pull/21))

## Artifacts

- Each server's Artifacts page keeps the pages, pictures, recordings, websites, files and notes made
  in its threads. They stay when a thread is deleted, and removed ones go to a bin. (moorage#7021,
  [#7](https://github.com/herki18/moorage-next/pull/7))
- A thread lists its artifacts, and any artifact except a website can be attached to a message.
  (moorage#7023, [#7](https://github.com/herki18/moorage-next/pull/7))
- An artifact keeps its earlier versions, takes comments pinned to a spot, and can be shared by a
  link that ends on a date you set or when you switch it off. (moorage#7038,
  [#18](https://github.com/herki18/moorage-next/pull/18))
- Websites and prototypes open from Artifacts, in the app or a new tab, walled off from the app.
  (moorage#7039, [#17](https://github.com/herki18/moorage-next/pull/17))
- Pictures and Snaps an agent made show as thumbnails under its reply. (moorage#7043,
  [#23](https://github.com/herki18/moorage-next/pull/23))
- A Snap can be taken in the browser too, agents read its marks and words, and it can be marked
  fixed and reopened. (moorage#7040, [#26](https://github.com/herki18/moorage-next/pull/26))

## Installation and updates

- Moorage Next has its own name, installation and service beside T3 Code.
  ([#1](https://github.com/herki18/moorage-next/pull/1))
- The desktop app, built from source, keeps its own data and never opens the official T3 Code's.
  (moorage#7001, [#3](https://github.com/herki18/moorage-next/pull/3))
- Moorage Next publishes its own server releases for Linux and Windows. A server installed from them
  updates itself, and an update that does not start is undone, Moorage Next's own databases
  included. (moorage#7027, [#5](https://github.com/herki18/moorage-next/pull/5),
  [#8](https://github.com/herki18/moorage-next/pull/8),
  [#10](https://github.com/herki18/moorage-next/pull/10))
- In the browser, Moorage Next and its dev version have icons you can tell apart. (moorage#7036,
  [#15](https://github.com/herki18/moorage-next/pull/15))
- A dev version can run as its own service beside the installed one, filled with examples to try
  (`scripts/moorage-next/dev.sh`). (moorage#7024, [#7](https://github.com/herki18/moorage-next/pull/7))
- Moorage Next merges all of T3 Code's updates; [MOORAGE.md](./MOORAGE.md) explains how.
