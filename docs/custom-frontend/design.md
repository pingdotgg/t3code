# Better T3 design rules

What this fork's interface holds itself to. Read this before changing the web UI, and when merging
a T3 Code release: whatever upstream adds should end up looking like it belongs here.

## Principles

- **One look per kind of thing.** The same status, account, reference, loader or meter looks and
  moves the same everywhere. A fix to one of them is a fix to all of them.
- **Quiet by default.** Black, white and gray, so a color that is left means something. Say a thing
  once: no repeated labels, counts or names.
- **Nothing jumps.** Content opens, closes and changes state in place. What leaves fades with its
  frame, a hover fill lasts as long as the pointer is there, and nothing shrinks empty.
- **Light and dark are equal**, and so are the plain and the Planet version of Horizon. Other themes
  must still work: use theme tokens, never fixed colors.
- **Reuse first.** Extend the shared component instead of styling a copy. Honor
  `prefers-reduced-motion`, and never repaint continuously.

## Settled choices

| Thing                                                           | How it looks                                                                                                                                                     | Where it lives                                                                  |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| What the agent does or waits for, questions, approvals, notices | One pill above the composer. It opens in place. No other floating banners                                                                                        | `chat/StatusDockCard.tsx`, `chat/StatusDock.css`, `chat/ThreadDockActivity.tsx` |
| Provider logos                                                  | Full brightness. Small ones carry a dot in the account's color. Short account names only in the model picker's side column, Favorites and search                 | `chat/ProviderInstanceIcon.tsx`                                                 |
| Usage                                                           | Shared meter: a soft base with fine cells, and a mark for an even pace                                                                                           | `chat/UsageMeter.tsx`                                                           |
| How long a turn takes                                           | "Working for 34s" at the top of the live turn, on one line with its earlier updates, and "Worked for" once done. The pill counts too                             | `chat/TimelineWorkGroupRows.tsx`                                                |
| Earlier updates                                                 | One line each: when it came and its first sentence. Opening one keeps its line as it was, and only the chevron turns. No marks for unread ones                   | `chat/MessagesTimeline.tsx`                                                     |
| Handoffs, and switches of model or account                      | One row above the message that made the change: what happened, then logo and name, an arrow, logo and name. A new effort alone is a small note under the message | `chat/TimelineContextRow.tsx`, `chat/V2LifecycleRow.tsx`                        |
| Working marks                                                   | One set of dot marks, one per kind of work                                                                                                                       | `TraceSignal`                                                                   |
| References                                                      | Files blue, conversations purple, tools orange                                                                                                                   | The shared reference chips                                                      |
| Loading images                                                  | The mosaic, light in light mode and dark in dark mode. Media that cannot load keeps a still frame of it. The full-screen viewer is always dark                   | `chat/ChatMarkdownMedia.tsx`                                                    |
| Dragging into a chat                                            | Works for anything that can be referenced, with the same chip under the pointer                                                                                  | The shared drag chip                                                            |
| Sidebar                                                         | Chats that need the person first, then groups, then working, then idle                                                                                           | `Sidebar.tsx`                                                                   |
| Sidebar rows                                                    | Title and status mark on the first line, project under it. Drafts too: the pen is their mark, and it becomes the discard button on hover                         | `sidebar/SidebarThreadRow.tsx`, `sidebar/SidebarDraftBlock.tsx`                 |
| Better T3 updates                                               | The icon's cells as a button at the bottom right of the sidebar, with what changed on hover. When T3 Code updates too, a part of its own release notes instead   | `sidebar/BetterT3UpdateButton.tsx`, `sidebar/SidebarUpdateReleaseNotes.tsx`     |
| Horizon                                                         | One theme with its variants, not several themes                                                                                                                  | `horizonTheme.ts`                                                               |

Paths are under `apps/web/src/components`, except `horizonTheme.ts` in `apps/web/src`.

When someone settles a new choice, change this table in the same commit. When a change is one people
will notice, add a line to [changes.md](./changes.md) too: the update popup shows it.
