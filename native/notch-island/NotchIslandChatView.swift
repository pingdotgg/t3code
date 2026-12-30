// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import SwiftUI

// One chat, opened from the island: its header, the live
// transcript, what the agent is waiting on, and a composer, inside the island.
// "Pop out" hands the chat to the app's thread pop-out window. Shared pieces
// (glyphs, buttons, palette) live in NotchIslandView.swift.

@available(macOS 13.0, *)
struct NotchIslandChatView: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        VStack(spacing: 10) {
            NotchIslandChatHeader(model: model)
            if let chat = model.chat {
                NotchIslandTranscript(
                    chat: chat,
                    icons: model.icons,
                    reduceMotion: model.reduceMotion,
                    toggle: model.onToggleItem
                )
                .id(chat.threadId)
                if chat.canOperate, let request = chat.userInput {
                    NotchIslandQuestionCard(
                        request: request,
                        labels: model.labels,
                        result: chat.answerResult,
                        reduceMotion: model.reduceMotion,
                        submit: { model.onAnswer(chat.threadId, request, $0, $1) }
                    )
                    .id(request.requestId)
                } else if chat.canOperate, let approval = chat.approval {
                    NotchIslandApprovalCard(
                        approval: approval,
                        labels: model.labels,
                        resolve: { model.onResolveApproval(approval.requestId, $0) }
                    )
                }
            } else {
                HStack(spacing: 7) {
                    NotchIslandSpinner(size: 12, reduceMotion: model.reduceMotion)
                    Text(model.labels.loadingChat)
                        .font(.system(size: 12))
                        .foregroundStyle(NotchIslandPalette.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            if let chat = model.chat, chat.canOperate, chat.threadId == model.chatThreadId {
                NotchIslandComposer(model: model, draft: model.draft(for: chat.threadId), chat: chat)
                    .id(chat.threadId)
            }
        }
    }
}

/// The chat's name and status, as its row shows them, with where to take it next.
@available(macOS 13.0, *)
private struct NotchIslandChatHeader: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        let row = model.chatRow
        let title = model.chat?.title ?? row?.title ?? ""
        let project = model.chat?.project ?? row?.project
        let state = model.chat?.state ?? row?.state
        HStack(alignment: .center, spacing: 9) {
            NotchIslandGlyph(icon: model.icon(provider: model.chat?.provider ?? row?.provider), size: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(NotchIslandPalette.ink)
                    .lineLimit(1)
                HStack(spacing: 4) {
                    if let project {
                        Text(project)
                        if state != nil { Text("·") }
                    }
                    if let state {
                        Text(model.labels.status(state))
                            .foregroundStyle(NotchIslandPalette.status(state))
                    }
                }
                .font(.system(size: 12))
                .foregroundStyle(NotchIslandPalette.muted)
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button(model.labels.popOut, action: model.onPopOutChat)
                .buttonStyle(NotchIslandSecondaryButtonStyle())
            Button(model.labels.openApp) {
                if let threadId = model.chatThreadId { model.onOpenThread(threadId) }
            }
            .buttonStyle(NotchIslandSecondaryButtonStyle())
        }
    }
}

/// Layout can move the bottom even when the reader hasn't scrolled.
struct NotchIslandTranscriptFollow {
    private var previous: CGRect?
    private var following = true
    private var pendingToggle: Bool?

    /// An opened fold that pushes the end out of view keeps its line where it is instead;
    /// closing one can land back on the end.
    mutating func toggled(open: Bool) {
        pendingToggle = open
    }

    mutating func viewportChanged(to height: CGFloat) -> Bool {
        guard let previous else { return false }
        return shouldScroll(content: previous, viewportHeight: height)
    }

    mutating func shouldScroll(content: CGRect, viewportHeight: CGFloat) -> Bool {
        guard viewportHeight > 0 else { return false }
        defer { previous = content }
        let atBottom = content.maxY <= viewportHeight + 1
        if let previous, content.minY != previous.minY {
            if content.minY > previous.minY && !atBottom {
                following = false
            } else if content.minY < previous.minY && atBottom {
                following = true
            }
        }
        if pendingToggle == true, let previous, content.height > previous.height {
            if !atBottom { following = false }
            pendingToggle = nil
        } else if pendingToggle == false && atBottom {
            following = true
            pendingToggle = nil
        }
        return following && !atBottom
    }
}

/// The transcript, newest at the bottom, which it follows while lines arrive.
/// Rows follow the app's chat: a bubble for the user, plain text for the agent,
/// and muted lines for its work, folded the way the app folds them. The host
/// decides which lines exist and which folds are open.
@available(macOS 13.0, *)
private struct NotchIslandTranscript: View {
    let chat: NotchIslandChat
    let icons: [String: NSImage]
    let reduceMotion: Bool
    let toggle: (String, Bool) -> Void

    private static let bottom = "notch-island-chat-bottom"
    @State private var follow = NotchIslandTranscriptFollow()

    var body: some View {
        GeometryReader { viewport in
            transcript(viewportHeight: viewport.size.height)
        }
    }

    private func transcript(viewportHeight: CGFloat) -> some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(chat.items.enumerated()), id: \.element.id) { index, item in
                        NotchIslandChatItem(
                            item: item,
                            icon: item.icon.flatMap { icons[$0] },
                            endsBranch: !branchContinues(after: index),
                            reduceMotion: reduceMotion,
                            toggle: { open in
                                follow.toggled(open: open)
                                toggle(item.id, open)
                            }
                        )
                        .padding(.top, gap(above: index))
                        .transition(reduceMotion ? .identity : .opacity)
                    }
                    // Also the room for the bottom fade, so the last line rests clear of it.
                    Color.clear.frame(height: NotchIslandChatMetrics.bottomFade).id(Self.bottom)
                }
                // Fold and insert rows without animating every streamed token.
                .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: chat.items.map(\.id))
                .frame(maxWidth: .infinity, alignment: .leading)
                // Room for the top fade, so the first line rests clear of it.
                .padding(.top, NotchIslandChatMetrics.topFade)
                .onGeometryChange(for: CGRect.self) { geometry in
                    geometry.frame(in: .named("notch-island-transcript"))
                } action: { frame in
                    if follow.shouldScroll(content: frame, viewportHeight: viewportHeight) {
                        proxy.scrollTo(Self.bottom, anchor: .bottom)
                    }
                }
            }
            .coordinateSpace(name: "notch-island-transcript")
            .onChange(of: viewportHeight) { height in
                if follow.viewportChanged(to: height) {
                    proxy.scrollTo(Self.bottom, anchor: .bottom)
                }
            }
            // Lines dissolve into the island at both edges instead of being cut.
            .mask(
                VStack(spacing: 0) {
                    LinearGradient(
                        stops: Self.fadeStops,
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: NotchIslandChatMetrics.topFade)
                    Color.black
                    LinearGradient(
                        stops: Self.fadeStops,
                        startPoint: .bottom,
                        endPoint: .top
                    )
                    .frame(height: NotchIslandChatMetrics.bottomFade)
                }
            )
        }
    }

    /// Eased rather than linear, so the edge has no visible start.
    private static let fadeStops: [Gradient.Stop] = [
        .init(color: .clear, location: 0),
        .init(color: .black.opacity(0.12), location: 0.3),
        .init(color: .black.opacity(0.55), location: 0.65),
        .init(color: .black, location: 1),
    ]

    /// An opened call's details sit on the branch without ending it.
    private func branchContinues(after index: Int) -> Bool {
        chat.items.dropFirst(index + 1)
            .prefix { $0.nested == true }
            .contains { $0.kind != .detail }
    }

    private func isNested(_ index: Int) -> Bool {
        index < chat.items.count && chat.items[index].nested == true
    }

    private func gap(above index: Int) -> CGFloat {
        guard index > 0 else { return 0 }
        func stacks(_ index: Int) -> Bool { chat.items[index].kind.isWorkLine || isNested(index) }
        return stacks(index) && stacks(index - 1) ? 0 : NotchIslandChatMetrics.rowGap
    }
}

/// The app's chat measures at the island's size: `leading-6` work rows with a
/// `size-5` glyph box, its message bubble, and the branches of an open group.
private enum NotchIslandChatMetrics {
    static let topFade: CGFloat = 22
    static let bottomFade: CGFloat = 14
    static let rowGap: CGFloat = 12
    static let workRowHeight: CGFloat = 24
    static let workGlyphBox: CGFloat = 20
    static let workGlyph: CGFloat = 15
    static let bubbleRadius: CGFloat = 16
    static let nestedInset: CGFloat = 22
    static let detailInset: CGFloat = 26
    static let detailMaxHeight: CGFloat = 220
    static let shimmerSpread: CGFloat = 64
}

func notchIslandElapsed(since startedAt: Double, at date: Date) -> String {
    let total = max(0, Int(date.timeIntervalSince1970 - startedAt / 1000))
    if total < 60 { return "\(total)s" }
    let days = total / 86_400
    let hours = total % 86_400 / 3_600
    let minutes = total % 3_600 / 60
    let seconds = total % 60
    if days > 0 { return hours > 0 ? "\(days)d \(hours)h" : "\(days)d" }
    if hours > 0 { return minutes > 0 ? "\(hours)h \(minutes)m" : "\(hours)h" }
    return seconds > 0 ? "\(minutes)m \(seconds)s" : "\(minutes)m"
}

@available(macOS 13.0, *)
private struct NotchIslandChatItem: View {
    let item: NotchIslandChat.Item
    let icon: NSImage?
    let endsBranch: Bool
    let reduceMotion: Bool
    let toggle: (Bool) -> Void

    var body: some View {
        if item.nested == true {
            content
                .padding(.leading, NotchIslandChatMetrics.nestedInset)
                .background(alignment: .topLeading) {
                    NotchIslandBranch(ends: endsBranch, passes: item.kind == .detail)
                        .stroke(NotchIslandPalette.branch, lineWidth: 1)
                }
        } else {
            content
        }
    }

    @ViewBuilder
    private var content: some View {
        switch item.kind {
        case .user:
            HStack(spacing: 0) {
                Spacer(minLength: 56)
                prose(NotchIslandPalette.ink)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(
                            cornerRadius: NotchIslandChatMetrics.bubbleRadius,
                            style: .continuous
                        )
                        .fill(Color.white.opacity(0.08))
                    )
            }
        case .assistant:
            prose(NotchIslandPalette.ink).padding(.vertical, item.nested == true ? 4 : 0)
        case .narration:
            prose(NotchIslandPalette.muted).padding(.vertical, item.nested == true ? 4 : 0)
        case .tool, .group, .more, .note:
            disclosure {
                if item.shimmer == true && !reduceMotion {
                    workLine.modifier(NotchIslandShimmer(active: true))
                } else {
                    workLine
                }
            }
        case .detail:
            NotchIslandDetailBlock(text: item.text, detail: item.detail ?? .init(format: .code))
                .textSelection(.enabled)
                .padding(.leading, NotchIslandChatMetrics.detailInset)
                .padding(.top, 4)
                .padding(.bottom, 6)
        case .working:
            workLine.modifier(
                NotchIslandShimmer(active: item.shimmer == true && !reduceMotion)
            )
        case .turn:
            VStack(alignment: .leading, spacing: 8) {
                disclosure { turnLine }
                if item.rule == true {
                    Rectangle().fill(NotchIslandPalette.line).frame(height: 1)
                }
            }
        }
    }

    private func prose(_ color: Color) -> some View {
        Text(Self.markdown(item.text))
            .textSelection(.enabled)
            .font(.system(size: 13))
            .foregroundStyle(color)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func disclosure<Line: View>(@ViewBuilder _ line: () -> Line) -> some View {
        if let open = item.open {
            Button { toggle(!open) } label: {
                line().frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }
                .buttonStyle(NotchIslandLineButtonStyle())
        } else {
            line().foregroundStyle(NotchIslandPalette.muted)
        }
    }

    private var workLine: some View {
        HStack(alignment: .center, spacing: 6) {
            if item.kind == .tool || item.kind == .group || icon != nil { glyph }
            sentence
                .contentTransition(reduceMotion ? .identity : .opacity)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: item.text)
                .font(.system(size: 13))
                .lineLimit(1)
                .truncationMode(.tail)
            if item.added != nil || item.removed != nil {
                HStack(spacing: 5) {
                    Text(verbatim: "+\(item.added ?? 0)").foregroundStyle(NotchIslandPalette.success)
                    Text(verbatim: "-\(item.removed ?? 0)").foregroundStyle(NotchIslandPalette.status(.failed))
                }
                .font(.system(size: 13).monospacedDigit())
                .fixedSize()
            }
            if item.open != nil, item.kind != .more { chevron }
        }
        .frame(height: NotchIslandChatMetrics.workRowHeight)
        .help(item.text)
    }

    /// What failed and what still runs belong to the sentence, so one truncation covers both.
    private var sentence: Text {
        let separator = item.kind == .group ? ", " : " · "
        var line = Text(verbatim: item.text)
        if let failure = item.failure {
            let failed = Text(verbatim: failure).foregroundColor(NotchIslandPalette.status(.failed))
            line = Text("\(line)\(separator)\(failed)")
        }
        if let running = item.running {
            line = Text("\(line)\(separator)\(running)")
        }
        return line
    }

    private var glyph: some View {
        let live = item.shimmer == true
        let fallback = item.kind == .group ? "square.stack.3d.up" : "wrench.and.screwdriver"
        return Group {
            if let icon {
                // Drawn as a mask so every glyph takes the row's ink.
                Image(nsImage: icon)
                    .renderingMode(.template)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(
                        width: NotchIslandChatMetrics.workGlyph,
                        height: NotchIslandChatMetrics.workGlyph
                    )
            } else {
                Image(systemName: item.icon.flatMap {
                    NSImage(systemSymbolName: $0, accessibilityDescription: nil) == nil ? nil : $0
                } ?? fallback)
                .font(.system(size: 12, weight: .medium))
            }
        }
        .foregroundStyle(item.failure != nil ? NotchIslandPalette.status(.failed)
                         : live ? NotchIslandPalette.status(.working) : NotchIslandPalette.muted)
        .frame(
            width: NotchIslandChatMetrics.workGlyphBox,
            height: NotchIslandChatMetrics.workGlyphBox
        )
        .overlay(alignment: .bottomTrailing) {
            if live {
                NotchIslandDot(color: NotchIslandPalette.status(.working), size: 5)
                    .overlay(Circle().stroke(Color.black, lineWidth: 1))
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: live)
        .accessibilityHidden(true)
    }

    private var turnLine: some View {
        HStack(spacing: 4) {
            if let startedAt = item.startedAt {
                TimelineView(
                    .periodic(from: Date(timeIntervalSince1970: startedAt / 1000), by: 1)
                ) { context in
                    Text(verbatim: "\(item.text) \(notchIslandElapsed(since: startedAt, at: context.date))")
                        .monospacedDigit()
                }
            } else {
                Text(item.text)
            }
            if item.open != nil { chevron }
        }
        .font(.system(size: 13))
        .lineLimit(1)
    }

    private var chevron: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .rotationEffect(.degrees(item.open == true ? 90 : 0))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: item.open)
            .frame(width: 12, height: 12)
            .accessibilityHidden(true)
    }

    /// Inline markdown with the text's own line breaks, styled as the app's
    /// chat: code in a monospaced chip, links in the accent. A message that
    /// does not parse is shown as written.
    private static func markdown(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        guard var parsed = try? AttributedString(markdown: text, options: options) else {
            return AttributedString(text)
        }
        for run in parsed.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                parsed[run.range].font = .system(size: 12, design: .monospaced)
                parsed[run.range].backgroundColor = Color.white.opacity(0.09)
            }
            if run.link != nil {
                parsed[run.range].foregroundColor = NotchIslandPalette.brand
            }
        }
        return parsed
    }
}

/// One block of an opened tool call, as the app's `ToolCallDetailsContent` draws it.
@available(macOS 13.0, *)
private struct NotchIslandDetailBlock: View {
    let text: String
    let detail: NotchIslandChat.Detail

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title = detail.title {
                Text(verbatim: title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(NotchIslandPalette.muted)
            }
            content
            if detail.badge != nil || detail.warning != nil {
                HStack(spacing: 6) {
                    if let badge = detail.badge { pill(badge, color: NotchIslandPalette.muted) }
                    if let warning = detail.warning { pill(warning, color: NotchIslandPalette.status(.approval)) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var content: some View {
        switch detail.format {
        case .code:
            framed {
                VStack(alignment: .leading, spacing: 0) {
                    if let header = detail.header {
                        Text(verbatim: header)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(headerColor)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                        Rectangle().fill(NotchIslandPalette.line).frame(height: 1)
                    }
                    scrollable {
                        code(text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        case .diff:
            framed {
                scrollable {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                            let tone = DiffTone(line: line)
                            code(line.isEmpty ? " " : line, ink: tone.ink)
                                .padding(.horizontal, 10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(tone.wash)
                        }
                    }
                    .padding(.vertical, 6)
                }
            }
        case .fields:
            framed {
                Grid(alignment: .topLeading, horizontalSpacing: 12, verticalSpacing: 5) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        let parts = line.split(separator: "\t", maxSplits: 1, omittingEmptySubsequences: false)
                        GridRow {
                            Text(verbatim: String(parts[0])).foregroundStyle(NotchIslandPalette.muted)
                            Text(verbatim: parts.count > 1 ? String(parts[1]) : "")
                                .foregroundStyle(NotchIslandPalette.ink)
                                .monospacedDigit()
                        }
                    }
                }
                .font(.system(size: 12))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .files:
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    code(line)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(NotchIslandPalette.wash)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(NotchIslandPalette.line)
                                )
                        )
                }
            }
        case .text:
            Text(verbatim: text)
                .font(.system(size: 12))
                .foregroundStyle(NotchIslandPalette.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var lines: [String] { text.components(separatedBy: "\n") }

    private var headerColor: Color {
        switch detail.tone {
        case .error, .removed: NotchIslandPalette.status(.failed)
        case .added: NotchIslandPalette.success
        case nil: NotchIslandPalette.muted
        }
    }

    private func code(_ text: String, ink: Color = NotchIslandPalette.ink) -> some View {
        Text(verbatim: text)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(ink)
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// Short content keeps its own height; long content scrolls inside the block.
    private func scrollable<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ViewThatFits(in: .vertical) {
            content()
            ScrollView(.vertical) { content() }
        }
        .frame(maxHeight: NotchIslandChatMetrics.detailMaxHeight)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func framed<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return content()
            .background(shape.fill(NotchIslandPalette.wash))
            .clipShape(shape)
            .overlay(shape.strokeBorder(NotchIslandPalette.line))
    }

    private func pill(_ label: String, color: Color) -> some View {
        Text(verbatim: label)
            .font(.system(size: 11))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .overlay(Capsule(style: .circular).strokeBorder(color.opacity(0.35)))
    }

    private struct DiffTone {
        let ink: Color
        let wash: Color

        init(line: String) {
            if line.hasPrefix("diff --git") || line.hasPrefix("index ")
                || line.hasPrefix("--- ") || line.hasPrefix("+++ ")
            {
                ink = NotchIslandPalette.muted
                wash = .clear
            } else if line.hasPrefix("+") {
                ink = NotchIslandPalette.success
                wash = NotchIslandPalette.success.opacity(0.1)
            } else if line.hasPrefix("-") {
                ink = NotchIslandPalette.status(.failed)
                wash = NotchIslandPalette.status(.failed).opacity(0.1)
            } else {
                ink = line.hasPrefix("@@") ? NotchIslandPalette.info : NotchIslandPalette.ink
                wash = .clear
            }
        }
    }
}

/// The elbow that ties a line to the open group above it.
private struct NotchIslandBranch: Shape {
    let ends: Bool
    var passes = false

    func path(in rect: CGRect) -> Path {
        let trunk = NotchIslandChatMetrics.workGlyphBox / 2
        let middle = NotchIslandChatMetrics.workRowHeight / 2
        let radius: CGFloat = 7
        var path = Path()
        if passes {
            guard !ends else { return path }
            path.move(to: CGPoint(x: trunk, y: 0))
            path.addLine(to: CGPoint(x: trunk, y: rect.height))
            return path
        }
        path.move(to: CGPoint(x: trunk, y: 0))
        path.addLine(to: CGPoint(x: trunk, y: ends ? middle - radius : rect.height))
        path.move(to: CGPoint(x: trunk, y: middle - radius))
        path.addQuadCurve(
            to: CGPoint(x: trunk + radius, y: middle),
            control: CGPoint(x: trunk, y: middle)
        )
        path.addLine(to: CGPoint(x: trunk + radius + 2, y: middle))
        return path
    }
}

/// A line that opens or closes: muted, and ink under the pointer, as in the app.
@available(macOS 13.0, *)
private struct NotchIslandLineButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(hovering ? NotchIslandPalette.ink : NotchIslandPalette.muted)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hovering = $0 }
    }
}

/// The app's `shimmer-group`: a soft dip in opacity that sweeps across the live line.
@available(macOS 13.0, *)
private struct NotchIslandShimmer: ViewModifier {
    let active: Bool
    @State private var swept = false

    func body(content: Content) -> some View {
        content
            .foregroundStyle(NotchIslandPalette.muted)
            .mask(
                GeometryReader { geometry in
                    let spread = NotchIslandChatMetrics.shimmerSpread
                    let width = (geometry.size.width + spread) * 2
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0.5 - spread / width),
                            .init(color: .black.opacity(active ? 0.2 : 1), location: 0.5),
                            .init(color: .black, location: 0.5 + spread / width),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    .frame(width: width)
                    .offset(x: swept ? 0 : geometry.size.width - width)
                    .animation(
                        active ? .linear(duration: 2).repeatCount(2, autoreverses: false) : nil,
                        value: swept
                    )
                }
            )
            .task(id: active) { swept = active }
    }
}

@available(macOS 13.0, *)
private struct NotchIslandQuestionCard: View {
    typealias Question = NotchIslandChat.UserInput.Question

    let request: NotchIslandChat.UserInput
    let labels: NotchIslandLabels
    let result: NotchIslandChat.SendResult?
    let reduceMotion: Bool
    let submit: ([String: [String]], String) -> Void
    @State private var selections: [String: [String]] = [:]
    @State private var attempt: String?
    @State private var failed = false

    private var pendingAttempt: String? {
        attempt == result?.requestId ? nil : attempt
    }

    private var complete: Bool {
        request.questions.allSatisfy { question in
            let count = selections[question.id]?.count ?? 0
            return count == 0 ? question.allowsEmpty : count >= question.minSelections
        }
    }

    var body: some View {
        VStack(spacing: 8) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(request.questions) { question in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(verbatim: question.question)
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(NotchIslandPalette.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if question.minSelections > 1 {
                                    Text("\(selections[question.id]?.count ?? 0) / \(question.minSelections)+")
                                        .font(.system(size: 12).monospacedDigit())
                                        .foregroundStyle(NotchIslandPalette.muted)
                                }
                            }
                            ForEach(question.options, id: \.value) { choice in
                                option(choice, for: question)
                            }
                        }
                    }
                }
                .padding(.trailing, 6)
            }
            .disabled(attempt != nil)
            HStack(spacing: 8) {
                if failed {
                    Text(labels.sendFailed)
                        .font(.system(size: 12))
                        .foregroundStyle(NotchIslandPalette.status(.failed))
                }
                Spacer(minLength: 0)
                if let attempt {
                    if result?.requestId == attempt && result?.accepted == true {
                        Image(systemName: "checkmark").foregroundStyle(NotchIslandPalette.success)
                    } else {
                        NotchIslandSpinner(size: 13, reduceMotion: reduceMotion)
                    }
                }
                Button(labels.send) {
                    guard attempt == nil, complete else { return }
                    let id = UUID().uuidString
                    attempt = id
                    failed = false
                    submit(selections, id)
                }
                .buttonStyle(NotchIslandPrimaryButtonStyle())
                .disabled(attempt != nil || !complete)
                .opacity(attempt != nil || !complete ? 0.5 : 1)
            }
        }
        .onChange(of: result) { receipt in
            guard let receipt, receipt.requestId == attempt, !receipt.accepted else { return }
            attempt = nil
            failed = true
        }
        .task(id: pendingAttempt) {
            guard let id = pendingAttempt else { return }
            try? await Task.sleep(for: .seconds(60))
            guard !Task.isCancelled, attempt == id else { return }
            attempt = nil
            failed = true
        }
        .padding(10)
        .frame(height: 218)
        .background(RoundedRectangle(cornerRadius: 12).fill(NotchIslandPalette.wash))
    }

    private func option(_ choice: Question.Choice, for question: Question) -> some View {
        let values = selections[question.id] ?? []
        let selected = values.contains(choice.value)
        let symbol = question.multiSelect
            ? (selected ? "checkmark.square.fill" : "square")
            : (selected ? "largecircle.fill.circle" : "circle")
        return Button {
            failed = false
            if selected && (question.multiSelect || question.allowsEmpty) {
                selections[question.id] = values.filter { $0 != choice.value }
            } else {
                selections[question.id] = question.multiSelect ? values + [choice.value] : [choice.value]
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: symbol)
                    .foregroundStyle(selected ? NotchIslandPalette.status(.input) : NotchIslandPalette.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: choice.label).foregroundStyle(NotchIslandPalette.ink)
                    if !choice.description.isEmpty && choice.description != choice.label {
                        Text(verbatim: choice.description).foregroundStyle(NotchIslandPalette.muted)
                    }
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 12))
            .padding(7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8).fill(
                selected ? NotchIslandPalette.info.opacity(0.18) : NotchIslandPalette.wash
            ))
            .contentShape(Rectangle())
        }
        .buttonStyle(NotchIslandPressStyle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// What the agent wants to do, with the answer one click away.
@available(macOS 13.0, *)
private struct NotchIslandApprovalCard: View {
    let approval: NotchIslandChat.Approval
    let labels: NotchIslandLabels
    let resolve: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(approval.summary)
                .font(.system(size: 12))
                .foregroundStyle(NotchIslandPalette.muted)
                .lineLimit(2)
            if let detail = approval.detail {
                ScrollView {
                    Text(verbatim: detail)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(NotchIslandPalette.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 90)
            }
            HStack(spacing: 6) {
                Spacer(minLength: 0)
                Button(labels.deny) { resolve(false) }
                    .buttonStyle(NotchIslandSecondaryButtonStyle())
                Button(labels.allow) { resolve(true) }
                    .buttonStyle(NotchIslandPrimaryButtonStyle())
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(NotchIslandPalette.wash)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(NotchIslandPalette.line)
                )
        )
    }
}

/// The app's small primary button: ink on the dark surface.
@available(macOS 13.0, *)
struct NotchIslandPrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(Color.black)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(NotchIslandPalette.ink.opacity(configuration.isPressed ? 0.8 : 1))
            )
    }
}

// Match the host's message limit, measured in UTF-16 code units.
func notchIslandCanSend(_ trimmedText: String) -> Bool {
    !trimmedText.isEmpty && trimmedText.utf16.count <= 20_000
}

/// Return queues while a turn is active. Steering always takes an explicit press.
@available(macOS 13.0, *)
private struct NotchIslandComposer: View {
    @ObservedObject var model: NotchIslandModel
    @ObservedObject var draft: NotchIslandDraft
    let chat: NotchIslandChat
    @FocusState private var focused: Bool

    var body: some View {
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = notchIslandCanSend(text)
        VStack(alignment: .leading, spacing: 4) {
            if draft.failed {
                Text(model.labels.sendFailed)
                    .font(.system(size: 12))
                    .foregroundStyle(NotchIslandPalette.status(.failed))
                    .padding(.leading, 12)
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField(model.labels.reply, text: $draft.text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .foregroundStyle(NotchIslandPalette.ink)
                    .lineLimit(1 ... 4)
                    .focused($focused)
                    .onSubmit { model.onSendChat(chat, chat.working ? .queue : .start) }
                    .padding(.vertical, 5)
                if draft.sending {
                    NotchIslandSpinner(size: 13, reduceMotion: model.reduceMotion)
                        .frame(width: 26, height: 26)
                } else if chat.working && !text.isEmpty {
                    if chat.steerRunId != nil {
                        Button(model.labels.steer) { model.onSendChat(chat, .steer) }
                            .buttonStyle(NotchIslandSecondaryButtonStyle())
                            .disabled(!canSend)
                            .opacity(canSend ? 1 : 0.5)
                    }
                    Button(model.labels.queue) { model.onSendChat(chat, .queue) }
                        .buttonStyle(NotchIslandPrimaryButtonStyle())
                        .disabled(!canSend)
                        .opacity(canSend ? 1 : 0.5)
                } else {
                    let disabled = !chat.working && !canSend
                    Button {
                        if chat.working { model.onStopChat(chat.threadId) }
                        else { model.onSendChat(chat, .start) }
                    } label: {
                        Image(systemName: chat.working ? "stop.fill" : "arrow.up")
                            .font(.system(size: chat.working ? 9 : 11, weight: .bold))
                            .foregroundStyle(disabled ? NotchIslandPalette.muted : Color.black)
                            .frame(width: 26, height: 26)
                            .background(
                                Circle().fill(disabled ? Color.white.opacity(0.1) : NotchIslandPalette.ink)
                            )
                    }
                    .buttonStyle(NotchIslandPressStyle())
                    .disabled(disabled)
                    .accessibilityLabel(chat.working ? model.labels.stop : model.labels.send)
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(Color.white.opacity(0.06))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(NotchIslandPalette.line)
                    )
            )
        }
        .onAppear { focused = true }
    }
}
