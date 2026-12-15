# What Moorage Next adds to T3 Code

Moorage Next is an unofficial fork of T3 Code. This file lists what it adds, one line each, with the
Work Item behind it and the pull request that brought it. A pull request that adds or changes a
feature updates its line here. Numbers like moorage#7041 are Work Items in Moorage, the tracker the
maintainer uses; they are not public.

## Products and Projects

- Products and their Projects are added, renamed and removed in Settings. The server keeps them, so
  every browser and app shows the same ones. (moorage#7009, [#2](https://github.com/herki18/moorage-next/pull/2), [#12](https://github.com/herki18/moorage-next/pull/12))
- The top bar says which Product or Project you are in and narrows every page to it.
  (moorage#7010, [#2](https://github.com/herki18/moorage-next/pull/2))
- Pull requests and Issues show only the repositories you want to see; a fork's original starts
  hidden. (moorage#7011, [#2](https://github.com/herki18/moorage-next/pull/2))

## Work

- Work Items, Milestones and Goals are kept on Moorage Next's own server, in a shape Moorage's items
  can be copied into. (moorage#7033, [#13](https://github.com/herki18/moorage-next/pull/13))
- A Work Item says what is happening, what it needs from you and the proof for each acceptance line,
  and shows where its thread and pull request are. (moorage#7012, [#2](https://github.com/herki18/moorage-next/pull/2))
- The Work list sorts by any column and narrows to Features, Stories or Bugs, and so does a
  Milestone's list. (moorage#7041, [#20](https://github.com/herki18/moorage-next/pull/20))
- A Milestone counts only finished items and shows the same rows as the Work list. (moorage#7019, [#2](https://github.com/herki18/moorage-next/pull/2))
- A Goal shows at a glance whether it is getting better. (moorage#7014, [#2](https://github.com/herki18/moorage-next/pull/2))
- A thread holds its Work Items, and each item shows its threads. (moorage#7034, [#14](https://github.com/herki18/moorage-next/pull/14))
- Agents read, file and update Work Items and are given the rules; only you accept, reject or mark
  an item Done. (moorage#7037, [#16](https://github.com/herki18/moorage-next/pull/16))
- Every agent with the Work tools, Pi, Muse Code and Cursor included, gets the rules and names items
  like Bug 233 so they show as chips. (moorage#7042, [#22](https://github.com/herki18/moorage-next/pull/22))
- A Work Item or artifact named in a thread shows as a chip, and one click opens it on the right.
  (moorage#7042, [#21](https://github.com/herki18/moorage-next/pull/21))

## Artifacts

- One Artifacts page keeps everything agents and people make, kept apart from the threads that made
  it, with a bin. (moorage#7021, [#7](https://github.com/herki18/moorage-next/pull/7))
- A thread lists its artifacts, and any artifact can be attached to a message. (moorage#7023, [#7](https://github.com/herki18/moorage-next/pull/7))
- An artifact keeps its earlier versions, takes comments pinned to a spot, and can be shared by a
  link that ends on a date you set or when you switch it off. (moorage#7038,
  [#18](https://github.com/herki18/moorage-next/pull/18))
- Websites and prototypes open from Artifacts and run in a window of their own. (moorage#7039, [#17](https://github.com/herki18/moorage-next/pull/17))
- Pictures and Snaps an agent made show as thumbnails under its reply. (moorage#7043, [#23](https://github.com/herki18/moorage-next/pull/23))

## Installation and updates

- Moorage Next has its own name, installation and service beside T3 Code. ([#1](https://github.com/herki18/moorage-next/pull/1))
- The desktop app keeps its own data and never opens the official T3 Code's. (moorage#7001, [#3](https://github.com/herki18/moorage-next/pull/3))
- Moorage Next publishes its own releases, and each computer updates itself; an update that does
  not start is undone, Moorage Next's own databases included. (moorage#7027, [#5](https://github.com/herki18/moorage-next/pull/5), [#8](https://github.com/herki18/moorage-next/pull/8), [#10](https://github.com/herki18/moorage-next/pull/10))
- Moorage Next and its dev version each have an icon you tell apart at a glance. (moorage#7036, [#15](https://github.com/herki18/moorage-next/pull/15))
- A dev version can run as its own service beside the installed one, filled with examples to try
  (`scripts/moorage-next/dev.sh`). (moorage#7024, [#7](https://github.com/herki18/moorage-next/pull/7))
- T3 Code's updates are merged in whole, after the full tests pass; [MOORAGE.md](./MOORAGE.md)
  explains how. (moorage#7016)
