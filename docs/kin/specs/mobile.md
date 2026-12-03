# Avalon Flow spec: mobile (phase 1)

The code keeps the earlier name "Kin" in its identifiers (commands, file and folder names, environment variables, tool names), and this document writes them as they are.

Status: draft, 7 Nov 2026. Covers DESIGN.md sections 5, 7 and 8 for the phase 1 mobile app. Prefix: MOB.

## Goal

The owner opens Avalon Flow on the phone and sees one chat list, with **Waiting on you** as the only highlighted thing. They message their lead in a direct chat. The lead's messages carry native cards: a task card that opens the T3 thread doing the work, and a deferral card with its buttons. The same buttons appear on the notification and the lock screen.

Out of scope for phase 1: groups and the floor manager (phase 2), generated HTML widgets (phase 2), live widgets, Live Activities and the home screen agenda widget (phase 3), the space switcher (phase 5). Phone-signed approvals are retired; historical cards remain read-only.

## What exists in T3

All paths are under `apps/mobile/src` unless noted. Each was read for this spec.

**Navigation.** The app does not use expo-router. It uses React Navigation 7 static config.

- `Stack.tsx` builds `RootStack` with `createWorkspaceStackNavigator({ screens: { ... } })`. Every page is a `createNativeStackScreen({ screen, linking, options })` entry, with presentation presets from `features/layout/route-options.ts` (`pageRoute`, `sheetRoute`, `modalRoute`). `SETTINGS_SCREENS` is already spread into the screen map, which is the pattern Avalon Flow copies.
- `App.tsx` derives deep links from the static config (`createPathConfigForStaticNavigation`), so a screen with a `linking` path is reachable by URL with no further change. It also holds `appServiceDisposers`, the list of app-lifetime installers (`installAgentNotificationNavigation(linkToAppPath)` is one of them).
- The top-level tabs are `NAVIGATION_TAB_ORDER = ["threads", "pullRequests", "usage"]` in `features/layout/workspace/navigation-tab-order.ts`. On iOS, `WORKSPACE_TAB_LABELS` in `navigation-tabs.ts` already relabels `threads` as **"Chats"**.
- `features/layout/useOpenWorkspaceDetail.ts` opens a thread from another page: it selects the detail on Android and pushes `Thread` on iOS. The `Thread` route's path is `threads/:environmentId?/:threadId?`.
- `features/home/HomeScreen.tsx` composes the thread list's header in `v2ListHeader` (line ~728), passed to `LegendList` as `ListHeaderComponent`.

**Thread and composer components.**

- `features/threads/ThreadComposer.tsx` and `features/threads/ThreadFeed.tsx` are tied to T3 threads. Their props require `EnvironmentThreadShell`, `ThreadId`, the thread outbox, and turn state. They can't render an Avalon Flow chat.
- `components/ComposerEditor.tsx` is the reusable editor. It is keyed by an arbitrary `draftKey` (`state/use-composer-drafts.ts`, `useComposerDraft(draftKey)`), and draft pruning only removes keys prefixed with an environment id (`removeComposerDraftsForEnvironment`). A `kin:` prefix is safe.
- `native/SelectableMarkdownText.tsx` renders message markdown. `components/RelativeTime.tsx` renders times. `components/ProviderIcon.tsx` draws provider marks.
- `features/threads/CustomSnoozeSheet.tsx` is a date and time picker with `onSnooze(snoozedUntil: string)`. Avalon Flow doesn't use it: a deferral's **Change** hands the item to the lead, which asks the owner.
- UI kit in `components/ui/`: `AppText` (`textRole`), `Button` (`tone: primary | secondary | danger | text | contrast`), `EmptyState` (`card | plain`), `ErrorBanner`, `Notice`, `LoadingStrip`, `ListRow`, `Toast`, `Sheet`, `Dialog`.

**Theming.** Uniwind (Tailwind classes) with tokens generated into `generated-uniwind-themes.css`: `bg-screen`, `bg-card`, `bg-card-alt`, `border-border`, `text-foreground`, `text-foreground-secondary`, `text-foreground-muted`, `bg-primary`, `text-primary-foreground`, `bg-secondary`, `text-warning-foreground`, `bg-danger`, `bg-user-bubble`, `text-user-bubble-foreground`. Fonts are DM Sans via `font-sans`, `font-t3-medium` and `font-t3-bold` (`global.css`). Shape and motion constants are in `lib/designTokens.ts` (`MOBILE_SHAPE`, `MOBILE_MOTION`). Avalon Flow adds no tokens.

**RPC client.** `packages/client-runtime/src/rpc/protocol.ts` builds the client from `WsRpcGroup` (`packages/contracts/src/rpc.ts`). Mobile wraps calls in environment-scoped atoms from `packages/client-runtime/src/state/runtime.ts`:

- `createEnvironmentRpcQueryAtomFamily(runtime, { label, tag, persistence?, staleTimeMs? })`
- `createEnvironmentRpcSubscriptionAtomFamily(runtime, { label, tag })`
- `createEnvironmentRpcCommand(runtime, { label, tag, concurrency? })`

The runtime is `connectionAtomRuntime` (`connection/runtime.ts`). Screens read atoms with `useEnvironmentQuery` (`state/query.ts`), which returns `{ data, error, isPending, refresh }`. Scheduled tasks are the closest analog (`serverEnvironment.scheduledTasksLive` in `state/server.ts`, used in `features/settings/SettingsScheduledTasksRouteScreen.tsx`). Two typing details matter:

- Stream tags must be listed in the `EnvironmentSubscriptionRpcTag` union in `packages/client-runtime/src/rpc/client.ts`, or the subscription helper won't accept them.
- `persistQuery(schema)` (`packages/client-runtime/src/state/queryPersistence.ts`) caches a query result on the device.

Connection state per environment is an `EnvironmentConnectionPhase`: `available | offline | connecting | reconnecting | connected | error | unsupported` (`packages/client-runtime/src/connection/presentation.ts`), read through `useEnvironments()` (`state/environments.ts`).

**Notifications** (`features/agent-awareness/`).

- `remoteRegistration.ts` gets the native APNs token (`Notifications.getDevicePushTokenAsync`) and registers it with T3's hosted relay (`makeRelayDeviceRegistrationRequest` in `registrationPayload.ts`, including `bundleId` and `apsEnvironment`).
- The server publishes thread-shaped `RelayAgentActivityState` (`environmentId`, `threadId`, `phase`, `headline`, `deepLink`) to the relay from `apps/server/src/relay/AgentAwarenessRelay.ts`. The relay builds the APNs push.
- `notificationNavigation.ts` owns the one global `Notifications.setNotificationHandler` and adds a response listener. `notificationPayload.ts` only routes deep links of the form `/threads/:environmentId/:threadId` and ignores anything else.
- No notification categories or action buttons exist anywhere in the app (`rg setNotificationCategoryAsync` finds nothing). `expo-notifications ~58.1.5` ships `setNotificationCategoryAsync`.

**Widgets for later.**

- `features/threads/McpAppWebView.tsx` exports `ThreadMcpApp`, bound to a thread turn item (`threadId`, `itemId`, `enqueueThreadOutboxMessage`). Its `outerDocument` (exported for the contract test) and its WebView `onMessage` secret check mark whether a real person tapped, which upstream uses only to allow full screen (Design correction 9). The reusable host is `makeMcpAppHost` in `packages/client-runtime/src/mcpApps/host.ts` (`@t3tools/client-runtime/mcp-apps`).
- `features/threads/HtmlRenderWebView.tsx` exports `HtmlRenderWebView({ uri, title, nested })`, which is reusable as is.
- `widgets/` holds `expo-widgets` Live Activities (`AgentActivity.tsx`) and the usage widget. Phase 3 adds the agenda widget and Live Activities there.

**Test and build rules that bind Avalon Flow code.** `dependency-graph.test.ts` fails on import cycles, so Avalon Flow files must never import `Stack.tsx` or `App.tsx`. `reactCompilerCoverage.test.ts` compiles every file with the React Compiler, so no ref reads during render and no manual memoization. Lint rule `t3code/no-unreasoned-state-sync` requires a reason comment on state-syncing effects. React component tests must be listed in `reactTests` in `apps/mobile/vite.config.ts`. Plain `*.test.ts` files run in the `unit` project.

## Design

### Where Chats goes

All Avalon Flow code lives in `apps/mobile/src/features/chats/`. It reaches upstream through three hooks:

1. **Routes.** `Stack.tsx` spreads `...KIN_SCREENS` into the root `screens` map, next to `...SETTINGS_SCREENS`. That is one import and one line. Avalon Flow's routes:

| Route             | Linking path                              | Preset                                     | Screen                                           |
| ----------------- | ----------------------------------------- | ------------------------------------------ | ------------------------------------------------ |
| `KinChats`        | `kin`                                     | `pageRoute({ title: "Avalon Flow" })`      | Chat list                                        |
| `KinWaiting`      | `kin/waiting`                             | `pageRoute({ title: "Waiting on you" })`   | Waiting on you                                   |
| `KinMemory`       | `kin/:environmentId/:orgId/memory`        | `pageRoute({ title: "Memory" })`           | What the leads remember, owner only              |
| `KinChat`         | `kin/:environmentId/:orgId/chats/:chatId` | `pageRoute({ duoMinimize: "onScrollUp" })` | Direct chat                                      |
| `KinCompanyChats` | `kin/:environmentId/:orgId/chats`         | `pageRoute`                                | The named company's Chats for old approval links |

2. **Avalon Flow is Home wherever a host runs Avalon Flow.** Avalon Flow stays non-coding: coding happens in a person's own T3 Code, connected through Avalon Flow's MCP endpoint. `state/kinHome.ts` (`kinPhoneHome` in client-runtime) makes Home the Avalon Flow list and its dock in an Avalon Flow-only build, on a teammate's phone, and on any phone whose saved or found host runs Avalon Flow, so nothing in Avalon Flow leads to the thread list and a launch never reopens a coding thread. Without an Avalon Flow host Home is upstream's workspace. `KinListSwitch` on the workspace's brand title (`WorkspaceRootScreen.tsx`, `WorkspaceBrandTitle.tsx`) and the `KinChats` page are the way into Avalon Flow from there. There is no Avalon Flow row in the thread list.
3. **App services.** `App.tsx` adds `installKin(linkToAppPath),` to `appServiceDisposers`, plus its import. It starts the outbox, the notification listener and the start-list check, and sits before upstream's notification router so Avalon Flow reads the cold-start response first.

Why not a fourth workspace tab: it isn't a one-line hook. A `"kin"` tab needs edits in `navigation-tab-order.ts` (order and labels), `navigation-tabs.ts` (icon), `workspace-tabs-state.ts` (`initialWorkspaceTabsState`), `WorkspaceExtraTab.tsx` (render), `WorkspaceToolbar.ios.tsx` (`SEARCH_LABELS`), `workspace-tab-navigation.ts` (the `tab !== "usage"` column rule), and `createWorkspaceStackNavigator.ios.tsx` (its hard-coded tab list), along with their tests. Revisit in phase 3, when Avalon Flow is the main surface.

### Which environment hosts Avalon Flow

Avalon Flow runs on the Avalon Flow host, which the phone reaches as an ordinary T3 environment. `useKinHost()` (**new**) picks it this way:

1. Use the environment id saved under Avalon Flow's own key (`kin.hostEnvironmentId`, through `MobileSecureStorage`, so no upstream storage file changes) if it is still in the catalog and doesn't answer as "not Avalon Flow". While the saved host is only connecting or reconnecting before an attempt has failed, it stays the host and its cache shows. Once it is down for longer (switched off, offline, failing, unsupported, or reconnecting after a failed attempt), a connected host whose `me` is non-empty stands in for it. A stand-in is never saved, so Avalon Flow goes back to the saved host when it reconnects; with no live host to stand in, the saved host's cache shows. An explicit Reconnect puts the saved host back in `connecting`, so its cache shows briefly while it tries. A saved host whose `me` is empty yields to another host that has an identity, and that host is saved.
2. Otherwise, use the first `connected` environment, in catalog order, whose `kin.orgs.list` call (chat spec) succeeds with a non-empty `me`, and save its id. A host whose `me` is empty is used only when no other host has an identity, and is never saved.
3. A server without the Avalon Flow RPCs answers the unknown method with a defect (`Exit.die("Unknown request tag: …")`), and one with Avalon Flow off, misconfigured or failed at startup answers `KinChatError.reason = "disabled"`. Treat both as "no Avalon Flow here", not as a failure, and never retry them. `unavailable` is a transient Avalon Flow failure: for the saved host or one that answered this run, `kin.orgs.list` retries it with the streams' backoff and the host stays Avalon Flow; any other host shows it as a transient error. A missing scope is "Not authorized".
4. A lost transport, an unreachable environment or a timeout says nothing about Avalon Flow: it is an `error` probe with `transient: true`. It never replaces the saved host and never picks an unsaved one. `kinClient.orgs` re-runs when the environment's next session comes up.

The rules are pure in `state/kinHost.ts` (`resolveKinHost`, `classifyKinProbe`) and unit-tested.

Phase 1 has one organization. `orgId` is carried in every route param and atom input anyway, so the space switcher (phase 5) only changes which `orgId` is passed.

Every Avalon Flow host uses the same org id (`kin-default`), so `(environmentId, orgId, chatId)` names a chat. Routes to one chat or action carry the environment id, and their screens read that host (`useKinHostAt`, `resolveKinHostAt`) rather than `useKinHost()`, so a link from one host never opens another host's cached chat. An offline route host shows its cache or the offline state. Device cache rows and composer drafts are keyed by environment too.

### Client state (`features/chats/state/kinClient.ts`, new)

Atoms are built on `connectionAtomRuntime`. As built in MOB-1 (`kinClient`): `orgs`, `inbox`, `chat`, `history`, `createDirect`, `send`, `markRead` and `widgetAction`. `registerPush` is described in MOB-10. Two differences from the sketch below:

- Every `kin.*` method, reads included, is in `CLIENT_GUARDED_RPC_SCOPES`, so `createEnvironmentRpcQueryAtomFamily` refuses them. `orgs` and `history` are query atoms that run the method through `createEnvironmentRpcCommand`'s scope check.
- `inbox` and `chat` (built in `state/kinStreams.ts`) fold their streams in `state/kinInboxModel.ts` and emit `KinSynced<State>` (`{ value, live, savedAt }`), only when the state changes. `chat` resubscribes with `afterSeq` = the highest contiguous seq held and `afterChangeSeq` = the last backlog's `lastChangeSeq`, both read at each (re)subscription. The backlog then carries missed messages plus older messages and widgets changed while away, applied by id. A changed message older than the oldest one held is dropped, not inserted, so "Load earlier" never skips the seqs between it and the window. Live events never move `afterChangeSeq`. A `reset` drops the held feed and re-reads the latest page with `history`.
- A `member` event with `leftAt` ends the `chat` stream with `left: true`, drops that chat's cache entry, and removes the chat from `inbox`. That removal reaches `inbox` only through an open chat stream; otherwise the host's next snapshot drops it. `KinChatError` `unavailable` is the only retryable Avalon Flow error: both streams resubscribe after 1 s, doubling to 30 s, and start over once events flow or a new session comes up, which also ends the wait. `disabled` holds until the host restarts: the chat stream shows `closed: "disabled"`, the inbox keeps its value, and both resubscribe on the next session, so a chat reopens when Avalon Flow comes back. Any other `KinChatError` on the chat stream is final and ends it with `closed` set to that reason instead of failing the atom; `not_found` and `not_allowed` also drop its cache entry. Neither `left` nor `closed` is cached.
- The Avalon Flow streams are scope-checked on the server only. The client checks scopes for `orgs`, `history` and the commands.

The original sketch:

```ts
export const kinClient = {
  orgs: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "kin:orgs",
    tag: KIN_CHAT_WS_METHODS.orgsList,
    staleTimeMs: 60_000,
  }),
  // Chat list plus Waiting on you, as one snapshot-then-deltas stream.
  inbox: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "kin:inbox",
    tag: KIN_CHAT_WS_METHODS.chatsSubscribe,
  }),
  chat: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "kin:chat",
    tag: KIN_CHAT_WS_METHODS.chatSubscribe,
  }),
  history: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "kin:history",
    tag: KIN_CHAT_WS_METHODS.chatHistory,
  }),
  send: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "kin:send",
    tag: KIN_CHAT_WS_METHODS.messagesSend,
  }),
  widgetAction: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "kin:widget-action",
    tag: KIN_CHAT_WS_METHODS.widgetsAct,
    concurrency: { mode: "singleFlight", key: ({ input }) => input.clientActionId },
  }),
  registerPush: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "kin:register-push",
    tag: KIN_PUSH_WS_METHODS.registerDevice,
  }),
};
```

Offline cache: the last inbox state, and the last 50 messages of each opened chat (with the widgets they anchor and the contiguous seq), are saved with `persistQuery(...)` under Avalon Flow's own `"kin"` cache kind (`state/kinCache.ts`). Each stream saves at most every 1.5 s and flushes its last change when it stops. A reset never saves its empty feed over cached messages. The store keeps the 40 most recently saved entries per environment and skips a record over 512 KiB. The cache belongs to `me[0].personId`. When the host answers with another person, or with none, that environment's Avalon Flow cache is cleared. The stream emits the cached value first with `live: false`. On a cold start, the cache renders at once, marked "Offline · last updated 9:41" from `savedAt`.

Offline edits (issue #12) are replayed by the change cursor above (#55); mobile no longer re-reads the latest page for them.

### Shapes mobile reads (owned by the chat spec)

These are the fields mobile needs. If the chat spec names them differently, it wins and this list becomes a checklist. As merged in `kinChat.ts`: `KinChatSummary` has `unread` and `lastMessage` but no `waitingCount`; mobile counts a chat's unresolved `KinWaitingItem`s instead. Chat kinds are `direct | team_group | project_group | router`.

```ts
// chat spec
KinChatSummary = { orgId, chatId, kind: "direct" | "team" | "project" | "router",
  title, members: KinChatMember[], last?: { authorLabel, preview, sentAt },
  unreadCount, waitingCount }
KinChatMember = { memberId, kind: "human" | "agent", displayName, initials,
  role: "owner" | "member" | "guest" }
KinMessage = { orgId, chatId, messageId, seq, author: KinAuthor, sentAt,
  text?: string, widget?: KinWidget, clientMessageId?: string }
KinAuthor = { _tag: "human"; userId; displayName } | { _tag: "agent"; agentId; displayName }
KinWidget = { widgetId, revision, kind: "task" | "approval" | "deferral" | ..., data }
KinWaitingItem = { waitingId, orgId, personId, chatId, messageId?, widgetId?,
  reason: "approval" | "decision" | "question" | "suggestion" | "mention",
  createdAt, resolvedAt?, resolution? }
// No title yet: the banner names kinds of item until lane A adds a title field to the contract.
// viewer context, from the inbox snapshot: { viewerUserId, viewerRole }

```

Push data, shared with the sender as `KinPushData` in `packages/contracts/src/kinPush.ts` and decoded by `features/chats/notifications/kinPushPayload.ts`:

```ts
export const KinPushData = Schema.Struct({
  kin: Schema.Literal(1),
  orgId: KinOrgId,
  chatId: Schema.optional(KinChatId),
  widgetId: Schema.optional(KinWidgetId),
  revision: Schema.optional(Schema.Number),
  pendingActionId: Schema.optional(Schema.String),
  deepLink: Schema.String, // must match /kin/... ; anything else is dropped
});
```

### Screens and states

Every screen handles the same seven states. Each state's copy is fixed below.

| State                   | Chat list                                                                           | Direct chat                                                                                         | Waiting on you                                                         |
| ----------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Loading (no cache)      | 6 skeleton rows                                                                     | `LoadingStrip` at the top, no bubbles                                                               | 3 skeleton cards                                                       |
| Loaded, cached, offline | Rows plus a `Notice`: "Offline. Last updated 9:41."                                 | Same notice; composer still accepts text, which is queued                                           | Same notice; buttons disabled with "Reconnect to answer"               |
| Empty                   | `EmptyState`: "No chats yet" / "Chats with your agents show up here."               | "Say hello to <agent>. It reads every message here." for a direct chat; "No messages yet" otherwise | "Nothing is waiting on you." (plain variant)                           |
| No Avalon Flow host     | `KIN_DEAD_END.noHost`, the words web uses too, with its action                      | Same                                                                                                | Same                                                                   |
| Error                   | `ErrorBanner` with the RPC message and Retry (`refresh()`)                          | Same, above the list                                                                                | Same                                                                   |
| Not authorized          | `KIN_DEAD_END.unauthorized`, the words web uses too                                 | Same                                                                                                | Same                                                                   |
| Many items              | `LegendList` with `recycleItems`; chats sorted by waiting first, then `last.sentAt` | Paged history: 50 per page, "Load earlier" at top, list anchored to the end                         | Sorted by `dueAt`, then `createdAt`; org label once there are two orgs |

**Chat list (`KinChatsScreen`, new).** Matches the mockup.

- **Waiting on you** sits at the top as one full-width banner: `bg-primary`, `text-primary-foreground`, radius `MOBILE_SHAPE.group`. It names up to two kinds of item, oldest first, then the rest ("2 questions · 1 more"), and shows a count. Waiting items have no title in the contract yet; naming items ("Confirm this reminder") needs that field from lane A. A tap opens `KinWaiting`. With nothing waiting, the banner is not rendered; nothing else in the list is ever highlighted (DESIGN 8.1).
- Each row shows the avatar, title, time (`RelativeTime`), a one-line preview prefixed with the author ("Lead: Payments test fixed"), and an unread count badge.
- **Avatars** (DESIGN 8.7): a person is the picture they chose, else their initials (`kinInitials`) on a colour their id picks (`kinInitialsTone`); an agent or a group is a static [blobatar](https://github.com/Alain00/blobatar) seeded by its id (`avatar.seed`), so a rename keeps the face and web draws the same one. A shared `KinAvatar` component draws all three. An agent's face moves only on an open chat (`kinLiveFaces`): the bar of a direct chat, and the working line, two at most.
- The footer row reads "Ask anything. It goes to the right team." In phase 1 it opens the direct chat with the lead. The router arrives in phase 3.

**Direct chat (`KinChatScreen`, new).**

- The header shows the lead's avatar, its name, and a subtitle of live status from widgets ("Working on 2 tasks"). Status never comes from message text (DESIGN 8.2).
- **Bubbles.** The owner's own messages sit on the right (`bg-user-bubble`). Others sit on the left, with a small author line. Text renders through `SelectableMarkdownText`. Links open through the existing link handling.
- **Folded agent talk** (DESIGN 8.3) renders as one dashed-border line: "QA and Tech lead disagreed on retries. **Settled on a fixed timeout.** 4 messages". A tap expands it. Phase 1 shows it if the server sends it.
- **Composer (`KinComposer`).** It wraps `ComposerEditor` with `draftKey = kin:${environmentId}:${orgId}:${chatId}`, plus a send `Button`. The placeholder is "Message Tech lead". There are no model, attachment or slash controls in phase 1.
- **Sending.** Send creates a `clientMessageId` (`lib/uuid.ts`) and shows the bubble at once as "Sending". When the stream carries a message with that `clientMessageId` (returned only to its author), the pending bubble gives way to it, even if the send reply was lost, so the author sees one bubble. Offline sends wait in an Avalon Flow outbox (`features/chats/state/kinOutbox.ts`, persisted, keyed by `clientMessageId`) and go out on reconnect. The server dedupes by `clientMessageId`, so anything short of a typed refusal (no connection, Avalon Flow `unavailable`, no reply within 30 s, a reply that fails to decode) waits and resends under the same id. A refusal (`KinChatError` other than `unavailable`, or `EnvironmentAuthorizationError`) can't succeed on resend: the bubble shows "Not sent: <reason>" with Edit, which moves the body back to the draft and drops the entry.
- **Outbox keying.** The outbox is keyed by environment and chat, not by person. That holds while an org has one person per device. Once orgs have more than one person, key entries by person too, so one person's unsent messages never go out under another's session.
- New messages arrive on the stream, live or in a reconnect backlog. While the reader is at the end, the list follows; otherwise a "New messages" pill counts others' messages past the latest one the reader has had on screen.

**Waiting on you (`KinWaitingScreen`, new).** A list of the same native cards the chat shows, each with its buttons. Each card links to its message in the chat: "Open in chat" scrolls to it.

### Native cards (`features/chats/widgets/`, new)

`KinWidgetView` switches on `widget.kind`. A kind this build can't draw renders "This card can't be shown here yet." and never falls back to HTML. The server-drawn `routine` card renders as plain text: a title and one line per row, with row links opening only over http(s).

**Message bodies are untrusted.** Agents write them, so a bubble never loads or opens an image (image syntax becomes the text "Image: alt" before parsing) and opens only http(s) links. A link's accessibility action names its real host whenever the link text doesn't. Cards use the app's native frame and buttons. Button labels are plain words (DESIGN 8.6).

**A click posts a structured action, not text.** `widgetAction({ orgId, chatId, widgetId, revision, actionId, clientActionId })`. While the action is in flight, the button shows a spinner and the other buttons are disabled. The server rejects an action whose `revision` is stale. The card then shows "This card changed. Check it again." and re-renders from the newer revision.

**Task card.** Data: `{ title, status: "queued" | "running" | "blocked" | "needs_decision" | "done" | "failed", progressText, startedAt, model: { provider, label }, thread: { environmentId, threadId }, pr?: { number, url } }`.

- Layout: the title, then progress text ("Codex · running tests · 4 min"). The model appears only here, small: a `ProviderIcon` at size 12 plus the label in `text-2xs text-foreground-muted` (DESIGN 8.6). An indeterminate bar shows while the task runs.
- The card updates in place when a new `revision` arrives. A new card is never appended for the same task.
- **Tap opens the thread:** `useOpenWorkspaceDetail()({ name: "Thread", params: { environmentId, threadId } })`. Diffs, logs and terminals stay there (DESIGN 8.8). Three cases change this:
  - The thread's environment isn't in the catalog: show a toast, "That thread is on an environment this phone doesn't know."
  - The environment is offline: navigate anyway. The thread screen already handles offline.
  - The thread was deleted: the thread screen shows its not-found state.
- A PR chip, if present, opens the PR with the existing `useOpenPullRequest` (`native/useOpenPullRequest.ts`).

**Deferral card.** Data: `KinDeferralCard` in `packages/contracts/src/kinLead.ts`: `{ itemId, title, dueAt, onDue: "remind" | "start" | "ask" | "chase", text, phase?, graceEndsAt?, actions? }`. The server lists the taps it takes in `actions`; the card draws those it knows, and a teammate only Undo. A card from an older server without `actions` offers Undo when confirmed and nothing after. Every button posts `value: itemId` (TRIG-7, TRIG-8).

| Phase               | Reads                                                                                                                                       | Buttons                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| none (confirm)      | "Set for Fri 13 Nov, 9:00. I'll ask you to start it then.", the server's `text` when it adds something, "Due in 3 days"                     | **Undo**                                                             |
| `heads_up`          | "Starting at 9:00." and "Starting in 12 min". Inside the grace window (`graceEndsAt`): "This was due at 9:00." then "Starting at 9:30."     | **Start now**, **Monday**, **Cancel**                                |
| `asked`             | Titled "Needs your decision". The server's `text`: tap Start now to start it, and why Avalon Flow won't start on its own, or that it's late | **Start now** (when the server can start it), **Monday**, **Cancel** |
| `started`           | "Started."                                                                                                                                  | none                                                                 |
| closed (`closedAt`) | "Closed."                                                                                                                                   | none                                                                 |

- Avalon Flow applies Start now, Monday and Cancel itself in the tap, with no agent turn, so the card says "Asked <Agent> to start it.", "Moved to Monday." or "Cancelled." and its buttons stay off until the next revision. Monday brings back the confirm card for next Monday 9:00.
- A tap on a card that changed since it was drawn is refused as changed: "This card changed. Check it again." A refusal stays on the card for the person who tapped even when the card changed or closed before the answer came; what was sent stays with its revision.
- Notices belong to the revision they were raised on and disappear when the card changes. A retry of the same action on the same revision after a dropped send reuses its `clientActionId`.
- The countdown follows the shared minute tick, never a timer of its own.
- All times are in the device timezone, written as "Fri 13 Nov, 9:00". They are built from whole `Intl.DateTimeFormat` strings, because Hermes leaves `hour` and `minute` out of `formatToParts`.

**Historical approval card.** Phone-signed approvals are retired. A saved card shows “Approval”
and “Approvals were removed from Avalon Flow.” It has no action buttons or signing prompt.

### Notifications with action buttons

**Sending (backend, this spec).** T3's relay can't carry Avalon Flow's pushes (see Design corrections). `apps/server/src/kin/push/KinPushSender.ts` sends APNs pushes directly from the Avalon Flow server, over HTTP/2 with token auth. The `.p8` key is a file on the Avalon Flow host outside the repo, named by `KIN_APNS_KEY_FILE`, with `KIN_APNS_KEY_ID`, `KIN_APNS_TEAM_ID` and `KIN_APNS_TOPIC` (the Avalon Flow bundle id), in the same environment as `KIN_ENABLED`. If any is missing or the key won't load, push is off: Avalon Flow still starts, nothing is sent, the server logs why, and `registerDevice` answers `sending: "unconfigured"`.

- Device tokens are registered through `kin.push.registerDevice` and removed through `kin.push.unregisterDevice` (contracts in `packages/contracts/src/kinPush.ts`, `kin:chat`, so a teammate's chat-only session registers too). A row is per org and token, owned by the person, session and DPoP key (`proof_key_thumbprint`) that last registered it. The phone registers on every connect, which moves the row to its current session. A person keeps at most 10 tokens per org; registering an 11th drops the one registered longest ago. Rows go away on unregister, when APNs says the token is dead, and when a T3 session revocation reaches them under the [device sign-in rules](../auth.md#revoking-and-blocking-a-device) (`revokedBySession`): the registering session was revoked before it expired, or a session of the row's `proof_key_thumbprint` was individually revoked before it expired. An expired session doesn't remove its rows, because a live socket outlives the session it connected with.
- A relay phone's DPoP session renews hourly under a new id while its socket keeps the first one, so the proof key join is what reaches a revoked relay phone. "Sign out other devices" never marks the caller's own key, so the caller's phone keeps its pushes. An owner's repair (`--repair-proof-key`) restores a phone's pushes, since the phone registers again on connect.
- A 410 drops the token only when Apple's `timestamp` is later than the row's `updated_at`, since a phone that registered again since then has a working token. `BadDeviceToken` drops it with a warning naming the APNs environment it was sent to. `DeviceTokenNotForTopic` means `KIN_APNS_TOPIC` is wrong, so it's logged as an error and the token stays. `InvalidProviderToken` is a key or id misconfiguration: it's logged as an error and the provider token is kept. `ExpiredProviderToken` signs a new provider token and retries once, but only if the current one is at least 20 minutes old, since APNs throttles faster renewal.
- Pushes go out four devices at a time. A request APNs doesn't answer within 10 seconds, or one that errors, ends that HTTP/2 connection. A connection idle for 5 minutes is replaced before use. No answer, a 500 or a 503 retries once on a new connection; a 429 is logged and the push dropped.
- A token registered by one person moves to another only once that revocation rule would remove its row, the session that registered it is gone, or that session has expired and the new registration comes from the same proof key (the phone re-pairing); otherwise `registerDevice` refuses with `registered_to_someone_else`. "Expired" reads only the session stored on the row, so a relay phone that renewed under a new session id counts as expired while still connected; only a caller holding that proof key can use this.
- The payload carries `aps.category` and `KinPushData`. A chat notification link names its environment, company and chat; other notifications may have no chat.
- The sender skips a device whose session has a live `kin.push.watch({ chatId })` stream. Upstream owns the foreground handler, so this check has to happen on the server. MOB-11 opens it while a chat is on screen with `watchKinChatForPush` (`@t3tools/client-runtime/kin-push`) and ends it when the chat leaves the screen or the app the foreground. The stream sends a beat every 15 seconds, and each pull refreshes the mark. The RPC server pulls only after the client acks the last beat, so a half-open socket stops suppressing within 45 seconds, whatever the chat's traffic. Until a client opens it, nothing is suppressed: the failure mode is an extra push, not a lost one.
- Avalon Flow sends no new approval pushes. A saved approval topic settles, and an old approval or action link opens the named company's Chats after link validation.
- Callers pass IDs after their transaction commits. The sender reads the committed recipients and owns the send fiber, so ending the request does not cancel the push.

**Test push (dev only).** Nishchay creates an APNs auth key (Keys, Apple Push Notifications service) in the team that signs the Avalon Flow build, then, on the Avalon Flow host with a development build installed, runs `cd apps/server && KIN_APNS_KEY_FILE=… KIN_APNS_KEY_ID=… KIN_APNS_TEAM_ID=… KIN_APNS_TOPIC=<bundle id> node scripts/kin-push-test.ts <device token> "$(cat ~/.t3/userdata/environment-id)" development`. The token comes from `Notifications.getDevicePushTokenAsync()` on the phone. APNs answering 200 and the banner showing is MOB-10's last "done when".

**Receiving (`features/chats/notifications/installKinNotifications.ts`, new).**

- It registers categories once at install, with `Notifications.setNotificationCategoryAsync`:

| Category id              | Actions (identifier: title)                                                     | Action `options` (set on each action) |
| ------------------------ | ------------------------------------------------------------------------------- | ------------------------------------- |
| `kin.approval`           | Legacy Review opens company Chats without acting                                | Retained for old notifications only   |
| `kin.deferral.confirmed` | none (its only tap, Undo, is on the card); an older build's buttons are removed | n/a                                   |
| `kin.deferral.heads_up`  | `start_now: Start now`, `monday: Monday`, `cancel: Cancel` (`isDestructive`)    | foreground, auth required             |
| `kin.message`            | none (tap opens chat)                                                           | n/a                                   |

- In phase 1 every action opens the app. Background actions are not reliable when the app has been killed.
- It adds its own `addNotificationResponseReceivedListener` and reads the synchronous `getLastNotificationResponse()` at install, so the cold-start tap is seen before upstream's consumer clears it. It decodes `KinPushData` and drops anything that fails or whose `deepLink` isn't `/kin/<environmentId>/<orgId>/(chats|actions)/<id>` with ids matching the push. A button acts only when the link names the current Avalon Flow host. Then it navigates with `linkToAppPath(deepLink)`.
- For an action id other than the default, it also posts `widgetAction` with a `clientActionId` derived from the notification identifier plus the action id, so a replayed response can't act twice. Upstream's thread router ignores these responses, because they carry no `/threads/` link.
- It registers the APNs token from `Notifications.getDevicePushTokenAsync()` with `kinClient.registerPush`. It reuses the existing permission prompt (`notificationPermissions.ts`) and never asks twice.

### Accessibility

- Every row and card is one accessibility element with a full label. A row reads "Tech lead, agent. Payments test fixed, PR 212 ready. 9:30. 3 unread." The shape of an avatar is not the only signal: the label says "agent", "person" or "group".
- The Waiting on you banner has `accessibilityRole="button"` and the label "Waiting on you, 3 items: 2 questions and 1 more".
- Card buttons are at least 44 pt tall. Destructive buttons say what they do ("Cancel deferral" in the accessibility label).
- A historical approval card reads as an ordinary heading and status line.
- Text uses `AppText` with `textRole`, so Dynamic Type applies. Rows grow instead of truncating at the accessibility sizes, and previews may wrap to 2 lines.
- Motion follows `MOBILE_MOTION`, with `ReduceMotion.System` on every Reanimated animation, as `ThreadComposer.tsx` does. The progress bar becomes static under Reduce Motion.
- Colour is never the only state signal: warnings carry text, and unread badges carry a number.

## Files

New, all under `apps/mobile/src/features/chats/` unless noted:

- `routes.tsx`: Avalon Flow's root-stack screens, including `KinCompanyChats` for old notifications.
- `KinHomeEntry.tsx`, `KinChatsScreen.tsx`, `KinChatScreen.tsx`, `KinWaitingScreen.tsx`
- `components/KinAvatar.tsx`, `KinChatRow.tsx`, `KinWaitingBanner.tsx`, `KinMessageBubble.tsx`, `KinFoldLine.tsx`, `KinComposer.tsx`, `KinScreenState.tsx` (the state table as one component)
- `widgets/KinWidgetView.tsx`, `KinTaskCard.tsx`, `KinDeferralCard.tsx`, `KinApprovalCard.tsx`, `kinCardPresentation.ts` (pure copy and format functions, unit-tested)
- `state/kinClient.ts`, `state/kinStreams.ts`, `state/kinCache.ts`, `state/useKinHost.ts`, `state/kinOutbox.ts`, `state/kinInboxModel.ts` (sorting, merge of deltas, unit-tested)
- `notifications/installKinNotifications.ts`, `notifications/kinPushPayload.ts`, `notifications/kinCategories.ts`
- `packages/contracts/src/kinPush.ts`, `apps/server/src/kin/push/KinPushSender.ts`, `apps/server/src/kin/push/KinPushDevices.ts` (backend)

Upstream files touched, one hook each:

| File                                                              | Hook                                                                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/mobile/src/Stack.tsx`                                       | `import { KIN_SCREENS } from "./features/chats/routes";` and `...KIN_SCREENS,` in `screens`                                                                   |
| `apps/mobile/src/features/home/HomeScreen.tsx`                    | `import { KinHomeEntry } ...` and `<KinHomeEntry />` after `{listHeader}` in `v2ListHeader`                                                                   |
| `apps/mobile/src/App.tsx`                                         | `import { installKin } ...` and `installKin(linkToAppPath),` in `appServiceDisposers`, before `installAgentNotificationNavigation` (outbox and notifications) |
| `apps/mobile/src/connection/platform.ts`                          | `import { clearKinOutboxEnvironment } ...` and its call in `layerEnvironmentOwnedDataCleanup`, beside the thread outbox                                       |
| `apps/mobile/src/components/ComposerEditor.tsx`                   | `pasteContext?: boolean` prop: `false` keeps pasted context as plain text, since Avalon Flow sends text only                                                  |
| `apps/mobile/src/features/development/ComponentCatalogScreen.tsx` | a "Avalon Flow" page rendering `<KinChatsCatalog />` (dev builds only)                                                                                        |
| `apps/mobile/src/persistence/mobile-database.ts`                  | `"kin",` in `ClientCacheKind`                                                                                                                                 |
| `apps/mobile/src/features/threads/McpAppWebView.tsx`              | `export` on `function outerDocument` (TRIG-19)                                                                                                                |
| `packages/client-runtime/src/rpc/client.ts`                       | Avalon Flow stream tags in `EnvironmentSubscriptionRpcTag` (one line per tag)                                                                                 |
| `packages/client-runtime/package.json`                            | the `./kin-push` export                                                                                                                                       |
| `apps/mobile/vite.config.ts`                                      | `"src/features/chats/**/*.test.tsx",` in `reactTests` (only if Avalon Flow adds component tests; none yet)                                                    |

## Interfaces to other specs

- **Chat spec:** owns `kinChat.ts` and the methods mobile calls: `listOrgs`, `subscribeInbox` (chat summaries, `KinWaitingItem`s, viewer id and role), `subscribeChat`, `listMessages` (paged by `seq`), `sendMessage` (dedupe on `clientMessageId`), and `sendWidgetAction` (dedupe on `clientActionId`; rejects a stale `revision`). It also owns adding them to `WsRpcGroup`, and the `CLIENT_GUARDED_RPC_SCOPES` entry for the write methods in `packages/contracts/src/clientRpcPermissions.ts`. Mobile needs `KinAuthor` resolved on the server, never from message text.
- **[Retired approvals](./approvals.md):** saved cards render without fetching pending actions or registering a key.
- **Lead spec:** posts task and deferral widgets, and updates them by `widgetId` plus a new `revision`. Folded agent talk arrives as a message kind.
- **Triggers spec:** the `once` trigger moves a deferral from `confirmed` to `heads_up` and then starts it. Its upstream contract tests should include the three mobile hooks, and the `/threads/` normalizer in `notificationPayload.ts` that Avalon Flow relies on to ignore Avalon Flow pushes.

## Security notes

- Historical approval cards contain no buttons; an old notification is navigation only.
- No widget kind falls back to a WebView in phase 1. Generated widgets (phase 2) go through `makeMcpAppHost`, and Avalon Flow adds its own real-tap gate on actions (Design correction 9).
- Push payloads hold ids and short fixed text only. Apple sees them.
- Deep links from notifications are checked before navigation. Legacy approval links must still match the company and, when present, the action in the payload.
- The `.p8` APNs key stays in a file on the Avalon Flow host, never in the repo or logs. Device tokens are never logged; logs use a 12-character hash.

## Tests and acceptance criteria

Commands, from `apps/mobile`: `vp run typecheck` and `vp test run --project unit src/features/chats`. Server: `vp test run apps/server/src/kin/push`.

- `kinInboxModel.test.ts`: waiting chats sort first, backlog changes replace held messages and widgets by id, contiguous-seq and change-cursor tracking, `leftAt` removal, reset and history. The author's `KinMessage` carries its `clientMessageId`, which the outbox (MOB-5) uses to replace the pending bubble.
- `kinHost.test.ts`: probe classification (including a transport error and a defect) and host choice.
- `kinStreams.test.ts`: across a session swap, the cached value comes first with `live: false`, the second subscription's `afterSeq` and `afterChangeSeq` come from the current state, no history page is re-read, `unavailable` backs off and resubscribes while other refusals close the chat, and a `left` event ends the chat, drops its cache entry and reaches the inbox.
- `kinApprovalPresentation.test.ts`: historical approval widgets must match their stored action ID.
- `kinDeferralPresentation.test.ts`: each phase's buttons and lines, grace-window copy, deferral time format across timezones and without `formatToParts`, countdown boundaries, one posted action per tap, `clientActionId` reuse on retry, and notices tied to a revision.
- `kinPushPayload.test.ts`: valid payloads route; `/threads/...`, `//evil`, query strings and malformed JSON are dropped; an action response produces one `widgetAction` per notification id.
- `KinPushSender.test.ts`: recipient and category behavior, foreground suppression and settling legacy approval topics.
- Upstream tests still pass: `dependency-graph.test.ts`, `reactCompilerCoverage.test.ts`, `notificationNavigation.test.ts`.
- Manual, on a device against the Avalon Flow host, captured as screenshots in the PR:
  1. The entry row appears on Home only when Avalon Flow is reachable.
  2. A message sent offline goes out on reconnect.
  3. Tapping a task card opens the T3 thread, and Back returns to the chat.
  4. A saved approval card is read-only.
  5. A lock-screen deferral heads-up with **Monday** reschedules it.
  6. VoiceOver reads a row and the approval card in order.

## Tasks

**MOB-1 Avalon Flow client state and host discovery** (UI)

- What: `kinClient.ts`, `useKinHost.ts`, `kinInboxModel.ts`, the offline cache with `persistQuery`, and the `EnvironmentSubscriptionRpcTag` hook.
- Files: `features/chats/state/*`, `packages/client-runtime/src/rpc/client.ts`.
- Depends on: CHAT-1.
- Done when: unit tests pass, and a dev screen logs the inbox snapshot from the Avalon Flow host.

**MOB-2 Routes and entry hooks** (UI)

- What: `KIN_SCREENS` with placeholder screens, the `Stack.tsx` and `HomeScreen.tsx` hooks, and `KinHomeEntry`.
- Files: `routes.tsx`, `KinHomeEntry.tsx`, the two upstream files.
- Depends on: MOB-1.
- Done when: `t3code-dev://kin` and `t3code-dev://kin/waiting` open their screens, the row is hidden against a plain T3 server, and typecheck and dependency-graph pass.

**MOB-3 Chat list screen** (UI)

- What: rows, `KinAvatar`, the Waiting on you banner, the footer row, and all seven states.
- Files: `KinChatsScreen.tsx`, `components/KinChatRow.tsx`, `KinWaitingBanner.tsx`, `KinAvatar.tsx`, `KinScreenState.tsx`.
- Depends on: MOB-2.
- Done when: the screen matches the mockup in light and dark, each state is reachable from fixtures in `ComponentCatalogScreen` (dev), and the VoiceOver labels match this spec.

**MOB-4 Direct chat: feed** (UI)

- What: bubbles, markdown, author lines, the fold line, paging, follow-the-end and the "New messages" pill.
- Files: `KinChatScreen.tsx`, `KinMessageBubble.tsx`, `KinFoldLine.tsx`.
- Depends on: MOB-2.
- Done when: 500 fixture messages scroll smoothly, "Load earlier" pages by 50, and the list stays anchored.

**MOB-5 Composer and outbox** (UI)

- What: `KinComposer` on `ComposerEditor`, the pending, failed and retry bubble states, and the persisted outbox.
- Files: `KinComposer.tsx`, `state/kinOutbox.ts`.
- Depends on: MOB-4, CHAT-6.
- Done when: a message sent in airplane mode is delivered once on reconnect (the server shows one message), and the draft survives an app restart.

**MOB-6 Widget switch and task card** (UI)

- What: `KinWidgetView`, `KinTaskCard`, in-place updates, opening the thread and PR, and the unknown-kind fallback.
- Files: `widgets/KinWidgetView.tsx`, `KinTaskCard.tsx`, `kinCardPresentation.ts`.
- Depends on: MOB-4, CHAT-8.
- Done when: tapping a live task card opens its T3 thread on iOS and Android, and a revision bump updates the same card.

**MOB-7 Deferral card** (UI)

- What: the deferral card in every phase (confirm, `heads_up`, `asked`, `started`, closed), its countdown, and its refusal copy.
- Files: `widgets/KinDeferralCard.tsx`, `widgets/kinDeferralPresentation.ts`.
- Depends on: MOB-6, TRIG-7, TRIG-8.
- Done when: each phase shows the server's buttons for it, each tap posts one action, and a stale revision shows "This card changed".

**MOB-8 Phone approvals.** Retired. Saved cards and links keep the compatibility described above.

**MOB-9 Waiting on you screen** (UI)

- What: the list of waiting cards, sorting, "Open in chat" with scroll-to-message, and the states.
- Files: `KinWaitingScreen.tsx`.
- Depends on: MOB-3, MOB-7.
- Done when: answering a card removes it from the list and from the banner count without a refresh.

**MOB-10 Push sender and device registration** (backend)

- What: `kinPush.ts` contracts, device storage per `orgId`, an APNs HTTP/2 sender with categories and foreground suppression.
- Files: `packages/contracts/src/kinPush.ts`, `apps/server/src/kin/push/*`.
- Depends on: CHAT-6.
- Done when: `KinPushSender.test.ts` passes, and a test push reaches a development build.

**MOB-11 Notification categories and routing** (UI)

- What: `installKinNotifications`, categories, token registration, cold-start handling, action-to-`widgetAction`, and the `App.tsx` hook.
- Files: `features/chats/notifications/*`, `App.tsx`.
- Depends on: MOB-2, MOB-10.
- Done when: payload tests pass; on a device, a legacy lock-screen **Review** opens company Chats without acting, and **Monday** reschedules from a killed app.

**MOB-12 Accessibility and polish pass** (UI)

- What: audit every screen against the accessibility section, Dynamic Type at the largest size, Reduce Motion, and Android TalkBack.
- Files: all of `features/chats`.
- Depends on: MOB-3 to MOB-9.
- Done when: a recorded VoiceOver walk-through covers the list, chat and historical card, and nothing truncates at the largest accessibility size.

## Design corrections

1. **No expo-router.** Navigation is React Navigation 7 static config in `Stack.tsx`. "Route map" in KIN.md means its `screens` object.
2. **"Chats" is taken on iOS.** `WORKSPACE_TAB_LABELS` already labels T3's thread tab "Chats". Avalon Flow can't rename it ("never rename in source"), so Avalon Flow's entry is labelled "Avalon Flow", with "Waiting on you" when it has items.
3. **An Avalon Flow tab is not a one-line hook.** It touches seven upstream files (listed above). Phase 1 uses a Home list row and root routes instead.
4. **Notification buttons can't ride T3's relay.**
   - Pushes are built by T3's hosted relay from thread-shaped `RelayAgentActivityState`. There are no categories.
   - The mobile router only accepts `/threads/...` links.
   - Avalon Flow's build gets its own bundle id (KIN.md), which the hosted relay most likely can't push to, since its APNs key belongs to T3's Apple team. Not verified, because the relay service isn't in this repo.
   - So Avalon Flow needs its own APNs sender (MOB-10) and an Apple Developer key from the owner.
5. **Phase mismatch.** DESIGN section 11 puts notification actions in phase 2. This spec puts them in phase 1 as asked. Decide which phase.
6. **Legacy approval notifications only navigate.** Their Review action opens company Chats.
7. **Widgets aren't drop-in reusable.** `ThreadMcpApp` and `ThreadFeed` are bound to T3 threads. Generated widgets (phase 2) must build on `makeMcpAppHost` and reuse `outerDocument`, which TRIG-19 exports.
8. **The foreground handler is single-owner.** Upstream owns `setNotificationHandler`, so Avalon Flow suppresses pushes for the chat on screen from the server.
9. **The real-tap check doesn't gate actions.** DESIGN 7 says generated widgets act "only on a real tap". Upstream's outer document sets `active` only for a real tap with focus on the app frame, but React Native reads it only to allow full screen. `callTool` is gated by tool type (read-only runs, changing tools ask to confirm) and `sendMessage` always asks to confirm. Phase 2's generated widgets add their own gate in Avalon Flow's host callbacks:
   - Read `active` synchronously when the callback is entered, before any `await`. It reaches the host through a ref set around a synchronous `host.receive`, so it is only valid then. TRIG-19 pins both the flag and the synchronous dispatch.
   - `active` means a real tap on this frame within the browser's transient-activation window, which lasts seconds and isn't consumed. So one tap can cover several posts. Avalon Flow allows one action per activation, and keeps upstream's confirm dialogs.
   - The gate covers `callTool`, `sendMessage`, `openLink`, `downloadFile` and `updateModelContext`. `updateModelContext` changes what the agent sees and has no upstream gate.

## Open questions

- Which Apple Developer team signs the Avalon Flow build, and who creates its APNs key? Android phones go through FCM (`apps/server/src/kin/push/Fcm.ts`), with `KIN_FCM_SERVICE_ACCOUNT_FILE` (ops/kin/host/README.md, Phone notifications).
- Is "Avalon Flow" the right label for the entry row, or should it carry the lead's name?
- Should the Waiting on you banner also show on T3's Home list when the Avalon Flow row is scrolled away (for example, as a pinned header)?
- Does phase 1 need folded agent talk, given there is one agent in a direct chat?
