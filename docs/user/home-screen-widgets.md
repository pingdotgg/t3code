# Home Screen widgets

> Home Screen widgets are in preview. Start the T3 Code server with `T3CODE_FEATURE_FLAGS=home_widgets` to give agents the widget tools. Placing a widget also needs the next version of the T3 Code mobile app; the current App Store and Google Play release cannot place them yet.

Ask any agent to make a widget for your phone, such as "a widget with my open PRs and which ones fail CI" or "a scoreboard for tonight's game". The agent gathers the data and lays it out as text, gauges and checklists. You then place it on your iOS or Android Home Screen with the T3 Code app.

## Add a widget

1. In a thread, describe the widget you want. The agent saves it to that environment.
2. On your phone, open T3 Code so it picks up the new widget, then long-press the Home Screen and add the **Custom Widget** from T3 Code.
3. Pick your widget by title: on iOS, edit the widget; on Android, choose it when you place it.

Tapping a widget opens the thread that made it.

## Keep it up to date

A widget shows what the agent last wrote. To refresh it on a schedule, ask for that too, for example "update this widget every morning at 8": the agent sets up a [scheduled task](./project-settings.md) that rewrites it. Your phone picks up changes when the T3 Code app syncs with that environment.

## Remove a widget

Remove it from your Home Screen as usual. To delete it everywhere, open **Settings → Home Screen widgets** in the mobile app, or ask an agent to delete it.
