// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import CoreGraphics
import SwiftUI

/// Owns the island panel for the `--island` mode: picks the display, keeps the
/// panel on the notch (or the top-center pill) through display, Space and
/// sleep changes, opens on hover, and reports clicks to the host. Selecting a row
/// docks its chat in the island. "Pop out" hands it to the app's thread window.
@available(macOS 13.0, *)
@MainActor
final class NotchIslandController {
    private static let openDelay: TimeInterval = 0.08
    private static let closeDelay: TimeInterval = 0.3
    private static let relayoutDelay: TimeInterval = 0.5
    /// Pointer polling backs up the global mouse monitor, which macOS does not
    /// deliver in every situation (secure input, some sandboxes). Fast only
    /// while the pointer is near the top of the island's screen.
    private static let nearPollInterval: TimeInterval = 0.1
    private static let farPollInterval: TimeInterval = 0.5
    private static let nearTopDistance: CGFloat = 160

    private let emitter: NDJSONEmitter
    private let model = NotchIslandModel()
    private var panel: NotchIslandPanel?
    private var hostingView: NotchIslandHostingView<NotchIslandView>?
    private var placement: NotchIslandPlacement?
    private var placementDisplayID: CGDirectDisplayID?
    private var notificationTokens: [(NotificationCenter, NSObjectProtocol)] = []
    private var eventMonitors: [Any] = []
    private var pointerPoll: Timer?
    private var openWork: DispatchWorkItem?
    private var closeWork: DispatchWorkItem?
    private var relayoutWork: DispatchWorkItem?
    private var lastPlacementEvent: [String: Any]?

    init(emitter: NDJSONEmitter) {
        self.emitter = emitter
        model.onOpenChat = { [weak self] id in self?.openChat(threadId: id) }
        model.onToggleSubagents = { [weak self] id in
            guard let self else { return }
            self.model.hoveredThreadId = nil
            if self.model.isChatDocked {
                self.model.expandedParentId = id
                self.showChatList()
            } else {
                self.model.expandedParentId = self.model.expandedParentId == id ? nil : id
                self.refreshInteraction()
            }
        }
        model.onOpenThread = { [weak self] threadId in
            self?.emitter.emit(["type": "island-open-thread", "threadId": threadId])
            // The chat continues in the app, so the island's copy closes.
            self?.closeChat()
            self?.collapse()
        }
        model.onOpenApp = { [weak self] in
            self?.emitter.emit(["type": "island-open-app"])
            self?.collapse()
        }
        model.onCloseChat = { [weak self] in self?.closeChat() }
        model.onShowChatList = { [weak self] in self?.showChatList() }
        model.onPopOutChat = { [weak self] in self?.popOutChat() }
        model.onSendChat = { [weak self] chat, mode in
            guard let self, let current = self.model.chat, current.canOperate,
                  current.threadId == chat.threadId, self.model.chatThreadId == chat.threadId,
                  current.working == (mode != .start) else { return }
            let draft = self.model.draft(for: chat.threadId)
            let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard notchIslandCanSend(text) else { return }
            var event = [
                "type": "island-chat-send", "threadId": chat.threadId,
                "dispatchMode": mode.rawValue, "text": text,
            ]
            if mode == .steer {
                guard let runId = chat.steerRunId, current.steerRunId == runId else { return }
                event["steerRunId"] = runId
            }
            guard let id = draft.beginSend() else { return }
            event["requestId"] = id
            self.emitter.emit(event)
        }
        model.onResolveApproval = { [weak self] requestId, allow in
            guard let self, let threadId = self.model.chatThreadId else { return }
            self.emitter.emit([
                "type": "island-chat-approval",
                "threadId": threadId,
                "requestId": requestId,
                "decision": allow ? "accept" : "decline",
            ])
        }
        model.onStopChat = { [weak self] threadId in
            guard let self, self.model.chatThreadId == threadId, self.model.chat?.working == true,
                  self.model.chat?.canOperate == true else { return }
            self.emitter.emit(["type": "island-chat-stop", "threadId": threadId])
        }
        model.onToggleItem = { [weak self] itemId, open in
            guard let self, let threadId = self.model.chatThreadId else { return }
            self.emitter.emit([
                "type": "island-chat-toggle",
                "threadId": threadId,
                "itemId": itemId,
                "open": open,
            ])
        }
    }

    func start() {
        model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        observe(NotificationCenter.default, NSApplication.didChangeScreenParametersNotification) { controller in
            controller.scheduleRelayout()
        }
        let workspace = NSWorkspace.shared.notificationCenter
        observe(workspace, NSWorkspace.didWakeNotification) { controller in
            controller.scheduleRelayout()
        }
        observe(workspace, NSWorkspace.activeSpaceDidChangeNotification) { controller in
            controller.refreshSuppression()
            // The new Space's windows settle a beat after the notification.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak controller] in
                controller?.refreshSuppression()
            }
        }
        observe(workspace, NSWorkspace.didActivateApplicationNotification) { controller in
            controller.refreshSuppression()
        }
        observe(workspace, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification) { controller in
            controller.model.reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        }

        // Pointer position only; global mouse monitors need no permission.
        let mask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged]
        if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] _ in
            MainActor.assumeIsolated { self?.pointerMoved() }
        }) {
            eventMonitors.append(global)
        }
        if let local = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.pointerMoved() }
            return event
        }) {
            eventMonitors.append(local)
        }

        // A right-click (two-finger click, or Control-click) on the island opens a
        // chat; Escape closes it. Local: only events in the helper's own panels.
        let chatMask: NSEvent.EventTypeMask = [.rightMouseDown, .leftMouseDown, .keyDown]
        if let chatMonitor = NSEvent.addLocalMonitorForEvents(matching: chatMask, handler: { [weak self] event in
            // Plain values only: events are not sendable into the actor.
            let type = event.type
            let keyCode = type == .keyDown ? event.keyCode : 0
            let control = event.modifierFlags.contains(.control)
            let windowNumber = event.windowNumber
            let handled = MainActor.assumeIsolated {
                self?.handleChatEvent(type: type, keyCode: keyCode, control: control, windowNumber: windowNumber)
                    ?? false
            }
            return handled ? nil : event
        }) {
            eventMonitors.append(chatMonitor)
        }
        // A press anywhere else closes a docked chat, as it would a menu. Presses
        // in the helper's own panels never reach a global monitor.
        if let outside = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown],
            handler: { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.model.isChatDocked else { return }
                    self.closeChat()
                }
            }
        ) {
            eventMonitors.append(outside)
        }

        relayout()
        adjustPointerPolling()
    }

    func stop() {
        openWork?.cancel()
        closeWork?.cancel()
        relayoutWork?.cancel()
        pointerPoll?.invalidate()
        pointerPoll = nil
        eventMonitors.forEach(NSEvent.removeMonitor)
        eventMonitors.removeAll()
        for (center, token) in notificationTokens {
            center.removeObserver(token)
        }
        notificationTokens.removeAll()
        panel?.orderOut(nil)
    }

    /// The open chat's transcript. One for a chat that is no longer open is dropped.
    func apply(chat: NotchIslandChat) {
        guard chat.threadId == model.chatThreadId, chat != model.chat else { return }
        if let result = chat.sendResult { model.draft(for: chat.threadId).resolve(result) }
        model.chat = chat
    }

    // MARK: - Chat

    /// Whether the event was used here, and so must not travel further.
    private func handleChatEvent(
        type: NSEvent.EventType,
        keyCode: UInt16,
        control: Bool,
        windowNumber: Int
    ) -> Bool {
        switch type {
        case .keyDown:
            // Escape.
            guard keyCode == 53, model.chatThreadId != nil else { return false }
            closeChat()
            return true
        case .rightMouseDown, .leftMouseDown:
            let secondary = type == .rightMouseDown || control
            // Inside a docked chat a right-click belongs to the text under it.
            guard secondary, let panel, windowNumber == panel.windowNumber, !model.isChatDocked,
                  let threadId = model.hoveredThreadId ?? model.snapshot.rows.first?.threadId
            else { return false }
            openChat(threadId: threadId)
            return true
        default:
            return false
        }
    }

    private func openChat(threadId: String) {
        model.hoveredThreadId = nil
        if model.chatThreadId != threadId { model.chat = nil }
        model.chatThreadId = threadId
        emitter.emit(["type": "island-chat-open", "threadId": threadId])
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        presentChat()
    }

    /// Grows the island into the open chat and gives it the keyboard.
    private func presentChat() {
        guard model.chatThreadId != nil else { return }
        openWork?.cancel()
        openWork = nil
        closeWork?.cancel()
        closeWork = nil
        model.isExpanded = true
        panel?.allowsKey = true
        panel?.makeKey()
        refreshInteraction()
        adjustPointerPolling()
    }

    /// The host asks for a chat inside the island (the mini chat's "Dock in notch").
    func open(chatThreadId threadId: String) {
        guard !model.isSuppressed, panel?.isVisible == true else { return }
        openChat(threadId: threadId)
    }

    /// Hands the chat to the app's thread window and lets go of it here.
    private func popOutChat() {
        guard let threadId = model.chatThreadId else { return }
        emitter.emit(["type": "island-chat-popout", "threadId": threadId])
        dismissChat()
    }

    func closeChat() {
        guard model.chatThreadId != nil else { return }
        emitter.emit(["type": "island-chat-close"])
        dismissChat()
    }

    /// Back from a docked chat to the list it was opened from.
    private func showChatList() {
        guard model.chatThreadId != nil else { return }
        emitter.emit(["type": "island-chat-close"])
        dismissChat(keepList: true)
    }

    private func dismissChat(keepList: Bool = false) {
        model.chatThreadId = nil
        model.chat = nil
        releaseIslandKeyboard()
        if !keepList { model.expandedParentId = nil }
        model.isExpanded = keepList
        refreshInteraction()
    }

    private func releaseIslandKeyboard() {
        guard let panel, panel.allowsKey else { return }
        panel.allowsKey = false
        panel.resignKey()
    }

    func apply(snapshot: NotchIslandSnapshot) {
        guard snapshot != model.snapshot else { return }
        model.snapshot = snapshot
        if model.expandedParentId != nil && model.expandedParent == nil {
            model.expandedParentId = nil
        }
        if let id = model.hoveredThreadId,
           !snapshot.rows.contains(where: { $0.id == id }),
           model.expandedParent?.subagents?.contains(where: { $0.id == id }) != true {
            model.hoveredThreadId = nil
        }
        refreshInteraction()
    }

    func apply(labels: NotchIslandLabels) {
        model.labels = labels
    }

    /// Provider glyphs arrive as the app's own SVG markup. macOS draws SVG data
    /// natively; where it cannot, the row falls back to a plain dot.
    func apply(iconMarkup: [String: String]) {
        var icons = model.icons
        for (provider, markup) in iconMarkup {
            icons[provider] = NSImage(data: Data(markup.utf8))
        }
        model.icons = icons
    }

    // MARK: - Placement

    private func observe(
        _ center: NotificationCenter,
        _ name: Notification.Name,
        _ handler: @escaping @MainActor (NotchIslandController) -> Void
    ) {
        let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                handler(self)
            }
        }
        notificationTokens.append((center, token))
    }

    private func scheduleRelayout() {
        relayoutWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated { self?.relayout() }
        }
        relayoutWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.relayoutDelay, execute: work)
    }

    private func relayout() {
        let screens = NSScreen.screens
        guard let placement = NotchIslandGeometry.placement(for: screens.map(Self.metrics(for:))) else {
            self.placement = nil
            placementDisplayID = nil
            panel?.orderOut(nil)
            return
        }
        self.placement = placement
        placementDisplayID = Self.displayID(for: screens[placement.screenIndex])
        model.placementKind = placement.kind
        model.notchSize = placement.notch.size

        let frame = NotchIslandGeometry.panelFrame(for: placement)
        let panel = ensurePanel(frame: frame)
        if panel.frame != frame {
            panel.setFrame(frame, display: true)
        }
        panel.orderFrontRegardless()
        refreshSuppression()
        refreshInteraction()

        let event: [String: Any] = [
            "type": "island-placement",
            "kind": placement.kind.rawValue,
            "notchWidth": Double(placement.notch.width),
            "notchHeight": Double(placement.notch.height),
        ]
        if let last = lastPlacementEvent, NSDictionary(dictionary: last).isEqual(to: event) { return }
        lastPlacementEvent = event
        emitter.emit(event)
    }

    private func ensurePanel(frame: CGRect) -> NotchIslandPanel {
        if let panel { return panel }
        let panel = NotchIslandPanel(frame: frame)
        let hostingView = NotchIslandHostingView(rootView: NotchIslandView(model: model))
        hostingView.frame = CGRect(origin: .zero, size: frame.size)
        hostingView.autoresizingMask = [.width, .height]
        panel.contentView = hostingView
        self.panel = panel
        self.hostingView = hostingView
        return panel
    }

    /// A pill would cover a fullscreen app's content, so it steps aside while
    /// one fills its display. The notch never needs to: fullscreen apps stop
    /// below the camera housing.
    private func refreshSuppression() {
        guard let placement, placement.kind == .pill, let displayID = placementDisplayID else {
            setSuppressed(false)
            return
        }
        let displayBounds = CGDisplayBounds(displayID)
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        let covered = windows.contains { window in
            guard (window[kCGWindowLayer as String] as? Int) == 0,
                  (window[kCGWindowOwnerPID as String] as? pid_t) != ownPID,
                  let boundsDictionary = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary)
            else { return false }
            return NotchIslandGeometry.coversDisplay(windowBounds: bounds, displayBounds: displayBounds)
        }
        setSuppressed(covered)
    }

    private func setSuppressed(_ suppressed: Bool) {
        guard model.isSuppressed != suppressed else { return }
        model.isSuppressed = suppressed
        // A hidden island cannot hold a chat.
        if suppressed, model.isChatDocked { closeChat() }
        if suppressed { collapse() }
        refreshInteraction()
    }

    // MARK: - Pointer

    private var islandScreenRect: CGRect {
        guard let panel else { return .null }
        let size = model.islandSize
        return CGRect(
            x: panel.frame.midX - size.width / 2,
            y: panel.frame.maxY - size.height,
            width: size.width,
            height: size.height
        )
    }

    private func adjustPointerPolling() {
        let point = NSEvent.mouseLocation
        let near = model.isExpanded || placement.map { placement in
            placement.screenFrame.contains(point)
                && placement.screenFrame.maxY - point.y <= Self.nearTopDistance
        } ?? false
        let interval = near ? Self.nearPollInterval : Self.farPollInterval
        guard pointerPoll?.timeInterval != interval else { return }
        pointerPoll?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.pointerMoved() }
        }
        timer.tolerance = interval / 5
        RunLoop.main.add(timer, forMode: .common)
        pointerPoll = timer
    }

    private func pointerMoved() {
        adjustPointerPolling()
        guard panel?.isVisible == true else { return }
        let point = NSEvent.mouseLocation
        // A docked chat stays open while the pointer is elsewhere, so there is
        // time to read and type; it closes on Escape or a press outside.
        if model.isChatDocked {
            openWork?.cancel()
            openWork = nil
            closeWork?.cancel()
            closeWork = nil
            routePointer(at: point)
            return
        }
        let zone = NotchIslandGeometry.hoverZone(presence: model.presence, island: islandScreenRect)
        if zone.contains(point) {
            closeWork?.cancel()
            closeWork = nil
            if !model.isExpanded, openWork == nil {
                let work = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated { self?.expand() }
                }
                openWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.openDelay, execute: work)
            }
        } else {
            openWork?.cancel()
            openWork = nil
            if model.isExpanded, closeWork == nil {
                let work = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated { self?.collapse() }
                }
                closeWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.closeDelay, execute: work)
            }
        }
        routePointer(at: point)
    }

    private func expand() {
        openWork = nil
        // Re-check: the pointer may have left, or the island hidden, meanwhile.
        let zone = NotchIslandGeometry.hoverZone(presence: model.presence, island: islandScreenRect)
        guard !model.isSuppressed, zone.contains(NSEvent.mouseLocation) else { return }
        model.isExpanded = true
        // A light tick on the trackpad, so opening feels physical.
        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        refreshInteraction()
        adjustPointerPolling()
    }

    private func collapse() {
        openWork?.cancel()
        openWork = nil
        closeWork = nil
        guard model.isExpanded else { return }
        model.hoveredThreadId = nil
        model.expandedParentId = nil
        model.isExpanded = false
        refreshInteraction()
    }

    /// Keeps the hit area on the island's current shape, and the panel
    /// click-through unless the pointer is on it.
    private func refreshInteraction() {
        guard let hostingView else { return }
        let size = model.islandSize
        let bounds = hostingView.bounds
        let originY = hostingView.isFlipped ? 0 : bounds.height - size.height
        hostingView.interactiveRect = model.presence == .hidden
            ? .zero
            : CGRect(x: (bounds.width - size.width) / 2, y: originY, width: size.width, height: size.height)
        routePointer(at: NSEvent.mouseLocation)
    }

    private func routePointer(at point: CGPoint) {
        guard let panel else { return }
        let takesPointer = model.presence != .hidden && islandScreenRect.contains(point)
        if panel.ignoresMouseEvents == takesPointer {
            panel.ignoresMouseEvents = !takesPointer
        }
    }

    // MARK: - Screens

    private static func displayID(for screen: NSScreen) -> CGDirectDisplayID? {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }

    private static func metrics(for screen: NSScreen) -> NotchIslandScreenMetrics {
        NotchIslandScreenMetrics(
            frame: screen.frame,
            visibleFrame: screen.visibleFrame,
            safeAreaTop: screen.safeAreaInsets.top,
            auxiliaryTopLeftWidth: screen.auxiliaryTopLeftArea?.width,
            auxiliaryTopRightWidth: screen.auxiliaryTopRightArea?.width,
            isBuiltIn: displayID(for: screen).map { CGDisplayIsBuiltin($0) != 0 } ?? false,
            statusBarThickness: NSStatusBar.system.thickness
        )
    }
}
