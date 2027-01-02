# Chrome Web Store release

The extension is not in the store yet. This is what a submission needs.

## Build the package

```sh
vp run --filter @t3tools/browser-extension build:store
```

This writes `apps/browser-extension/dist-store.zip`. Build it from a stable release tag: the store refuses a version number it has already had, and nightlies and previews share theirs with the next stable release.

The package differs from the `dist` build that T3 Code hands out:

- It leaves out the page engine for Firefox and Safari, which runs an agent's script with `eval`. The store allows code that is not in the package only [through the `debugger` and `userScripts` APIs](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements). The build fails if any bundled file could run text as code another way.
- It leaves out shared modules the extension never uses, and is not minified, so reviewers have less to read and can read it.
- It asks the user to agree, in a page that opens after the install, before it looks at a page or pairs. The store requires the extension itself to say what it handles and to get agreement [before it handles any](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq). If what it handles changes, change that text and ask again.
- It does not ask for `activeTab`, which access to all sites already covers.

CI builds it with the desktop app. Each stable release carries it as `T3-Code-chrome-web-store-<version>.zip`.

## Decide whether to submit

Shared T3 Code changes in nearly every release, often without changing the extension. Compare the package with the one of the version the store has, both from their GitHub releases:

```sh
node scripts/compare-extension-packages.ts <live.zip> <next.zip>
```

It ignores comments and version numbers, and answers:

- `same`: nothing to submit.
- `submit`: the code changed.
- `ask`: the manifest or the text users agree to changed. Check the privacy policy and the store's privacy form first. Chrome can turn the extension off until each user accepts a new permission.

Submit only while no version is in review: a later release carries the same changes, and replacing one in review starts the wait again.

Submitting is by hand for now. The store's API cannot create the listing, so automating the rest waits for the first approved version.

## Before the first submission

The [privacy policy](https://t3.codes/privacy-policy) must cover the extension, with the store's Limited Use statement.

## Privacy practices answers

Keep these true to the code. An answer that no longer matches is grounds for removal.

### Single purpose

> Lets the AI coding agents you run in T3 Code open and use browser tabs on your computer, in tabs you can see and take back at any time.

### Permissions

**`debugger`**

> Agents test and use web pages for the user. In tabs an agent opened, or the user handed to it, the extension uses the Chrome DevTools Protocol to read the page's structure, take screenshots, click, type, answer dialogs, set the page size and run scripts the user's agent wrote. No other API can send trusted input or capture a tab that is not in front. It never attaches to any other tab, and Chrome shows its debugging bar while it is attached.

**Host permission `<all_urls>`**

> The user decides which sites an agent works on, and that can be any site, including a development server on their own computer, so a fixed list is not possible. The extension uses this access to draw a badge in an agent's tab that shows what the agent is doing and lets the user take the tab back, to connect to the T3 Code server the user paired, whose address differs for each user, and to recognise a T3 Code page that offers to pair. That last check runs when a page finishes loading. It looks for one T3 Code tag and sends nothing anywhere.

**`scripting`**

> Runs functions that ship in this package: one draws the badge in an agent's tab, one checks whether a loaded page is T3 Code, and one reads the pairing link from a T3 Code page. It never runs code received from elsewhere.

**`tabs`**

> Opens, finds, focuses and closes the agent's tabs, and reads their address and title so the user can see in the popup which tabs agents have. It reads the address of the tab in front when the user opens the popup, to offer handing that tab to an agent, and of pages that finish loading, to recognise T3 Code. Addresses of tabs agents do not have never leave the browser.

**`webRequest`**

> Only observes, and only in an agent's tab. It reads which network address answered, so that a tab is stopped if a public-looking address leads to the user's home or office network while the user has not allowed that. It does not change or block requests, or record them.

**`declarativeNetRequest`**

> Blocks an agent's tab from loading addresses on the user's own computer or local network, unless the user allowed that for the paired server. The rules name only agents' tabs. Other tabs are never affected.

**`storage`**

> Keeps the user's settings in the browser: that they agreed to the data use, the paired servers and their access tokens, the sites the user always allows, the name they gave this browser, and which tabs agents have. The list of tabs is cleared when the browser quits.

**`alarms`**

> Wakes the extension once a minute to reconnect to a paired server after Chrome has stopped the service worker. It is set only while a server is paired and not paused.

### Remote code

Answer **Yes**.

> An agent the user runs in T3 Code can send a script to run in a page, as a developer does in the DevTools console. It runs only through `chrome.debugger` (`Runtime.evaluate`), only in a tab that agent has, and never with access to extension APIs. Everything else the extension does is in this package, unminified.

### Data use

An agent can read whatever is on the pages in its tabs, so declare every kind of data a page may hold: personally identifiable, health, financial, authentication, personal communications, location, web history, user activity and website content.

All three certifications hold: the data is not sold, not used for anything unrelated to the single purpose, and not used for creditworthiness or lending.
