# Developer tools on Desktop

Open any developer tool from the Right Panel's **Open a surface** launcher or the `+` (**Add panel surface**) menu, listed directly below **Side chat**. Developer tools are available on Desktop across all threads, including projects without Git and scratch threads. Each tool opens in its own Right Panel tab alongside Browser, Terminal, Files, Diff, and Side chat, and follows the Right Panel when you toggle, resize, maximize, reorder, reopen closed tabs, or pop the panel out into a standalone window.

Inputs stay in the Desktop window, including when the thread uses a remote server. Close and reopen a tool tab to resume editing. Closing the window clears its drafts.

| Tool               | What it does                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base64             | Encode UTF-8 text or decode Base64 back to text.                                                                                                                  |
| JSON               | Format a document with two-space indentation. A syntax error shows its line and column. Formatting preserves large integers and duplicate keys.                   |
| URL parameters     | Encode or decode a single parameter value, including spaces, Unicode, and embedded URLs.                                                                          |
| Unix timestamp     | Convert seconds or milliseconds to local time and UTC. To convert back, enter local time as YYYY/MM/DD HH:mm:ss or fill in the six date and time fields.          |
| UUID v7            | Generate 1–1,000 time-ordered identifiers at once. Copy the batch with one UUID per line.                                                                         |
| Cron expression    | Build a schedule by field or paste an expression and select **Parse expression**. The preview lists the next five runs in your chosen time zone.                  |
| Text diff          | Paste original and revised text directly in the tab and select **Compare**. Wide panels show inputs and changes side by side. Indentation counts as a change.     |
| Password generator | Generate 8–128 characters using the selected groups. The default is 24 characters with uppercase letters, lowercase letters, digits, and symbols.                 |
| Data storage       | Live bidirectional conversion across `bit`, `B`, `KB`, `MB`, `GB`, `TB`, `PB`, and `EB`, switching between Binary (`1024` / IEC) and Decimal (`1000` / SI) bases. |
| Subnet calculator  | IPv4/CIDR network details, bidirectional mask/wildcard/required-hosts sizing, paginated subnet splitting, and IPv4 dotted/integer/hex/binary conversion.          |

The Unix clock updates every second while visible. **Stop** freezes the display, **Refresh** reads the current time once, and **Start** resumes updates. Switching away or closing the tab stops the timer. Each converter keeps its own input and unit.

The Cron editor opens with a schedule that runs every second in your local time zone. Select a field to set a range, a step, or individual values. Drag across values to select several at once. **Common schedules** includes presets such as every five minutes and daily at midnight.

Five-field expressions keep crontab rules, including Sunday as 0 or 7. With six or seven fields, use `second minute hour day month weekday [year]`, number weekdays from Sunday (1) to Saturday (7), and put `?` in either day or weekday. For example, `0 0 9 ? * MON-FRI` runs at 09:00 on weekdays. Explicit years range from 1970 through 2099. A schedule that ends sooner shows only its remaining runs.

Data storage uses exact arbitrary-precision integer math, so large values such as `1 EB` convert to bits without floating-point drift. Switch between **Binary (1024)** (`KiB`–`EiB`) and **Decimal (1000)** (`KB`–`EB`) to compare OS-reported sizes with drive specifications.

Subnet calculator accepts pasted `IP/CIDR` notation (such as `192.168.1.10/24`) and keeps the CIDR prefix and dotted-decimal subnet mask synchronized. It handles `/0`, RFC 3021 `/31` point-to-point links, and `/32` single-host routes, rejects non-contiguous masks, and paginates large subnet splits so rendering stays fast.

**Copy** writes the current value to the system clipboard. Switching tabs, closing the tab, or closing the Right Panel clears the generated password from the app. A password you copied remains on the system clipboard until its contents change.
