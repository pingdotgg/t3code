# Custom languages

On web or desktop, open **Settings → General → Display** and choose **Import language file**. On mobile, open **Settings → General → Language**. The app applies the language immediately and remembers it on that client. Import a revised file with the same locale to replace it. You can switch languages in the picker or use **Remove** to delete an imported language.

A language file is JSON with a BCP 47 `locale`, a display `name`, and a `messages` object. Use a locale that the app does not already ship. Copy message IDs and placeholder structure from the current English catalog for the client you are translating.

- [Web and desktop app interface](../../apps/web/src/i18n/translations/en.json)
- [Mobile app interface](../../apps/mobile/src/i18n/translations/en.json)
- [Desktop menus and dialogs](../../apps/desktop/src/i18n/translations/en.json)

To share one file across clients, put web translations in `messages`, mobile translations in `mobileMessages`, and optional desktop menu and dialog translations in `desktopMessages`. For a mobile-only file, either `messages` or `mobileMessages` works.

Missing messages use English. The language settings show how many messages matched the current interface catalog at import. Files can be up to 2 MB. Each device or browser profile imports its own copy.
