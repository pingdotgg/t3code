# Design pattern catalog (Labs)

Agents that design or build UI can look up how real apps do it. The catalog holds more than 2,400 recorded interactions from real apps: gestures, transitions and motion, each with a guide that says what happens and what to check when you build it. An agent asked for a bottom sheet, a swipeable carousel or a pull to refresh can study real examples instead of designing from habit.

## It is on by default

Turn it off with **Settings → Labs → Design pattern catalog** on the server where your agents run. Off hides the tools from every thread.

## What agents get

Agents can find the closest examples for a task, search by tag, app or pattern, read a guide, and get links to the recording and screenshot. You see each lookup in the thread like any other tool call. Recordings open on GitHub, in your browser.

## Where the data comes from

The catalog is not part of The Hub. The server downloads it from the public [21ar/open-ui](https://github.com/21ar/open-ui) repository the first time an agent needs it (about 20 MB) and keeps a local copy, so later lookups are fast and nothing downloads when the server starts. Ask an agent to refresh the catalog when you want newer entries. This is unrelated to the OpenUI answers Labs setting.
