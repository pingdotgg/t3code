# TV mode

TV mode is a full-screen, game-styled layout for driving agents from across the room, on a large monitor or a TV. It is built for a wireless keyboard and mouse, or for a gamepad mapped to keys plus speech-to-text software that types for you. It works on web and desktop, locally or over a remote connection, and uses its own dark palette.

TV mode covers working with active threads, starting threads, and watching usage. Everything else, such as settings and adding projects, stays in the normal layout.

## Start and exit

Open `/tv` on the device you want to use, or choose **Enter TV mode** in the command palette. TV mode is saved per device, so turning it on for the TV does not change your laptop.

Press `Q` in the hub, or choose **Exit TV mode** in the command palette, to return to the normal layout.

## Load TV mode in the desktop app

Build the web app from the TV mode branch using the instructions in [Custom frontends on desktop](./custom-frontends.md). Use a desktop version that matches the branch's upstream release. For a nightly, set `APP_VERSION` to the version shown in **About T3 Code** when you run `vp build`.

In the desktop app, choose **View → Use Custom Frontend…**, select the fork's `apps/web/dist` folder, and choose **Trust and Use**. TV mode is enabled by default when this build is loaded as a custom frontend. If you exit TV mode, the app remembers that choice. You can re-enter it from the command palette.

Choose **View → Restore Bundled Frontend** to switch back to the desktop app's original frontend.

Click the gauge in the top right or press `Shift+U` outside a text field to hide or show usage limits in the hub and in threads. TV mode remembers your choice on this device. You can still open the full Usage page with `U` in the hub.

## The hub

The hub shows one ring of thread cards at a time. Rings are stacked: by project to begin with, or by status (Pinned, Waiting on you, Failed, Working, Idle) after you press `G`. Threads waiting on you come first, and the project with the most urgent thread is shown first. The top left corner names the current ring and the ones above and below it. Your remaining subscription limits are in the top right corner.

| Key       | In the hub                                       |
| --------- | ------------------------------------------------ |
| `←` `→`   | Move between threads                             |
| `↑` `↓`   | Move to the ring above or below                  |
| `Enter`   | Open the thread                                  |
| `G`       | Switch between grouping by project and by status |
| `N`       | Start a thread                                   |
| `P`       | Pin or unpin the thread                          |
| `S`       | Settle the thread                                |
| `U`       | Open Usage                                       |
| `H`       | Show or hide the key hints                       |
| `+` / `-` | Make everything larger or smaller                |
| `F`       | Toggle full screen                               |
| `Q`       | Exit TV mode                                     |

Press `N` from the hub or a thread. Use left and right to switch connected machines, up and down to choose a project, then `Enter` to open a draft. The model picker opens next. Choose a model or dismiss it to keep the default. The machine you selected takes precedence over automatic load balancing for this draft.

Settling or unpinning shows an **Undo** notice. A settled thread leaves the hub; find it again in the normal layout.

With a mouse, click a card to select it and click it again to open it. The scroll wheel moves between threads, and the names in the top left corner move between rings.

## Switching and dictation

Use `[` and `]` to cycle across projects in creation order, newest first. The list wraps and skips settled, snoozed and archived threads. Press `W` to cycle just through requests and approvals. The number beside **Waiting on you** counts those threads.

Press `I` to focus the prompt at the end of the current text, then start dictation. Your speech-to-text app must type or paste into the focused field. TV mode never sends dictated text automatically. Press `Escape` to leave the field before using letter shortcuts.

| Key      | In a thread                                                                      |
| -------- | -------------------------------------------------------------------------------- |
| `M`      | Open the model picker                                                            |
| `A`      | Focus a pending answer or approval. Move with the arrows and choose with `Enter` |
| `↑` `↓`  | Scroll the conversation                                                          |
| `Tab`    | List tables, images, PDFs and videos in the visible part of the conversation     |
| `D`      | Toggle the diff. Use left and right for files and up and down to scroll          |
| `Escape` | Back out of the current view, then return to the hub                             |

Scroll the conversation to the relevant message before opening the item list. Use up and down to pick an item, then `Enter` to preview it. Left and right switch items. Up and down scroll the preview. Press `Enter` to play or pause a video. `Escape` closes the preview, then the list. Workspace links use the connected machine’s file viewer. External links may open separately.

## Using a gamepad

Press `K` or click the keyboard icon. Choose an action, press `Enter`, then press the replacement key. Assigning an already used key swaps the two assignments. **Reset** restores the defaults on this device.

Map your controller to keyboard events with a mapping app. Use arrows on the D-pad, `Enter` and `Escape` for confirm and back, and `[` and `]` on the shoulder buttons. For a button that works while typing, assign a function key such as `F13` in both TV mode and your mapper. Letters, digits, brackets and `Tab` only work outside text fields. The hub reserves `G H P S U F Q K`.
