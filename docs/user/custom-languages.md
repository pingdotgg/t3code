# Custom languages

On web or desktop, open **Settings → General → Display** and choose **Import language file**. On mobile, open **Settings → General → Language**. Review the counts and select **Apply language file**. The app remembers the language on that client. You can switch languages in the picker or use **Remove** to delete an imported language.

A language file is JSON with a BCP 47 `locale`, a display `name`, and a `messages` object. Use a locale that the app does not already ship. Copy message IDs and placeholder structure from the current English catalog for the client you are translating.

- [Web and desktop app interface](../../apps/web/src/i18n/translations/en.json)
- [Mobile app interface](../../apps/mobile/src/i18n/translations/en.json)
- [Desktop menus and dialogs](../../apps/desktop/src/i18n/translations/en.json)

To share one file across clients, put web translations in `messages`, mobile translations in `mobileMessages`, and optional desktop menu and dialog translations in `desktopMessages`. For a mobile-only file, either `messages` or `mobileMessages` works.

## Update a language file

1. Choose **Download updated file** next to the language. On mobile, choose **Export updated file** and save it from the share sheet. If you installed a pack with an older version of T3 Code, reimport your original file first to recover any catalogs that version didn't keep.
2. Edit the new English entries in the catalogs. The `needsTranslation` lists identify them by message ID. Leave these IDs in place as you translate. T3 Code recognizes edited entries when you reimport. If the English wording is the translation you want, remove that ID from the corresponding list.
3. Import the file and review the changes before applying them. Unedited English entries still count as missing and use the app's English fallback. The `review` section holds translations whose message IDs are no longer in the app. Use them as a reference when translating the new entries.

The exported file keeps all three catalogs. Files can be up to 4 MB. Each device or browser profile imports its own copy.
