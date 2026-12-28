# Studio (Labs)

Studio puts six apps right next to your threads: **PhotoCraft** for photos and raster art, **VectorCraft** for vector illustration, **FigCraft** for interface design, **FilmCraft** for video editing, **SoundCraft** for audio and **PdfCraft** for reading PDFs, commenting on them and filling in their forms. Open a file from your project, edit it, and save it straight back, or ask an agent to make the changes for you.

The apps are open-source web builds of the Craft apps. They run in your browser or in the desktop app, kept apart from The Hub so a file you open can't reach your account or your other work.

## Turn it on

Studio is in Labs and off by default. Turn on **Settings → Labs → Studio** for each server you want it on. Everyone who uses that server then sees Studio, and its agents can use it.

## Open an app or a file

- **Open Studio** beside a thread, then pick the app you want.
- **Open a project file** in Studio. It opens in the app that handles it, such as VectorCraft for an `.svg`, FilmCraft for an `.mp4` or PdfCraft for a `.pdf`.

The first time you open an app, The Hub downloads it once to your server, which can take a minute for the larger apps. After that it opens straight away.

Each Studio tab belongs to the thread you opened it in. It keeps running in the background when you switch to another tab or another thread, so you come back to your work where you left it. Studio doesn't run inside a popped-out thread window; return the thread to the main window to see it.

## Save to your project

When you opened a file from your project, the app's **Save** writes it back to that file.

Files up to 512 MB save when you're connected directly, on the same machine or over your LAN or Tailscale. Through T3 Connect or another relay, saves are limited to 50 MB.

## Share a Studio tab with another thread

To work on the same document from two threads, open the share menu in the Studio tab's header and choose **Share with thread…**, then pick a thread. You can also use **Share Studio tab with thread…** in the command palette. The tab then appears in that thread's panel too. It's the same running app, not a copy: edits show in both threads, and agents in both threads can work in it.

A shared tab names the thread it came from. To stop sharing, choose **Stop sharing** in the share menu, from either thread, or close the tab in the thread it was shared with. Closing the tab in the thread that owns it closes it everywhere.

You can share a tab only with threads on the same server.

## The Studio window

Open Studio in its own window for more room. The window starts the app fresh, so save your work in the side panel first; whatever is open there doesn't move across.

A Studio window opened from a thread's Studio is used with that thread, so that thread's agents can work in it. A window opened any other way isn't used with any thread until you choose one: pick **Use with thread…** in the window's header. From the same header you can share the window with other threads, stop sharing it, use it with another thread, or choose **Stop using with** to take it away from the thread. Agents can't pick a window for themselves.

If a thread has both a Studio tab and a Studio window, its agent keeps working in whichever it used last. Before it has used either, it works in the window while that window has focus, and otherwise in the tab.

## Ask an agent to work in Studio

Ask an agent in a thread to do something in Studio, such as "open logo.svg in VectorCraft and make the background transparent" or "trim the first five seconds off intro.mp4". The agent works only in that thread's own Studio tabs and windows and in those shared with that thread, never in another thread's. Open the thread to watch it as it goes.

If the thread has no Studio tab yet, the agent uses the thread's Studio window if it has one; otherwise it opens a tab in the Hub window you used most recently, even while you're looking at another thread. An agent never replaces a document with unsaved changes. An agent can also add a project file to the document you have open in SoundCraft, such as a sample or a MIDI file, without replacing anything. The file can also come from the chat: attach a song in the chat and ask the agent to break it down in SoundCraft.

Agents need a Hub window open to use Studio. If none is open, the agent will tell you.

## Instruments for SoundCraft

An agent can add a free instrument to your SoundCraft session: a General MIDI SoundFont, pianos,
orchestral strings, woodwinds, brass and percussion, drums or synths. Ask, for example, "play this
melody on a grand piano in SoundCraft". The first time, your server downloads the pack once, which
can take a few minutes for the larger ones (up to about 280 MB). After that it loads straight away.

To see who made the apps and the instruments on your server, and under which licence, choose
**Credits** (the ⓘ button) in a Studio tab's header.

## What each app can do today

| App         | Project files                      | Agent control                 |
| ----------- | ---------------------------------- | ----------------------------- |
| VectorCraft | Open and save                      | Yes                           |
| FilmCraft   | Open and save                      | Yes                           |
| FigCraft    | Open and save                      | Coming with the company build |
| SoundCraft  | Saves download through the browser | Yes                           |
| PdfCraft    | Open and save                      | Yes                           |
| PhotoCraft  | Coming soon                        | Coming soon                   |

PhotoCraft works on its own today: open and save files with its own menus.

PdfCraft opens each PDF in a tab of its own, so a PDF you open next doesn't close the one before. Save each one before you move on: a PDF saved after you opened another is offered as a new file, and you confirm where it goes.

## Good to know

- **App preferences reset.** Settings you change inside an app, such as panel layout or recent colours, aren't kept between sessions.
- **Save before you leave.** Studio doesn't save for you, and an app reloaded in a new window starts empty.
- **Desktop and web only.** The mobile apps don't show Studio.
