// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import SwiftUI

// What the island shows: the closed ears and the open list, laid out like the
// app's sidebar. Shared pieces (rows, glyphs, buttons, motion) live in
// NotchIslandView.swift.

// MARK: - Closed ears

/// The closed island's ears: the AK Code mark on the left, the leading
/// status glyph and the count on the right (a muted 0 when nothing is going).
@available(macOS 13.0, *)
struct NotchIslandClosedEars: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        let snapshot = model.snapshot
        HStack(spacing: 0) {
            if let logo = NotchIslandBrand.logo {
                Image(nsImage: logo)
                    .renderingMode(.template)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(height: 13)
                    .foregroundStyle(NotchIslandPalette.ink)
                    .frame(width: NotchIslandGeometry.earWidth - 8)
            }
            Spacer(minLength: 0)
            // Always there, so a glance says how many chats are going: 0 at rest.
            HStack(spacing: 5) {
                leadGlyph(snapshot.lead)
                Text("\(snapshot.count)")
                    .font(.system(size: 12, weight: .medium).monospacedDigit())
                    .foregroundStyle(
                        snapshot.count > 0 ? NotchIslandPalette.ink : NotchIslandPalette.muted
                    )
                    .contentTransition(.numericText())
            }
            .frame(width: NotchIslandGeometry.earWidth - 4)
        }
        .padding(.horizontal, 4)
        .frame(height: model.notchSize.height)
        .contentShape(Rectangle())
        .onTapGesture { model.onOpenApp() }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(model.labels.openApp)
    }

    @ViewBuilder
    private func leadGlyph(_ lead: NotchIslandSnapshot.Lead) -> some View {
        switch lead {
        case .needsYou: NotchIslandTrailingGlyph(state: .approval, reduceMotion: model.reduceMotion)
        case .working: NotchIslandTrailingGlyph(state: .working, reduceMotion: model.reduceMotion)
        case .finished: NotchIslandTrailingGlyph(state: .done, reduceMotion: model.reduceMotion)
        case .failed: NotchIslandTrailingGlyph(state: .failed, reduceMotion: model.reduceMotion)
        case .idle: EmptyView()
        }
    }
}

// MARK: - Sidebar

/// The sidebar: chats grouped under muted section labels, like "Recent" and
/// "Today" there.
@available(macOS 13.0, *)
struct NotchIslandSidebarContent: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        let rows = model.snapshot.rows
        let reduceMotion = model.reduceMotion
        if rows.isEmpty {
            NotchIslandEmptyRow(model: model)
                .notchStagger(1, reduceMotion: reduceMotion)
        } else {
            ScrollViewReader { proxy in
                ScrollView(.vertical) {
                    VStack(spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            if index == 0 || rows[index - 1].group != row.group {
                                Text(sectionTitle(row.group))
                                    .font(.system(size: 12))
                                    .foregroundStyle(NotchIslandPalette.muted)
                                    .padding(.leading, 10)
                                    .padding(.bottom, 4)
                                    .frame(maxWidth: .infinity, alignment: .bottomLeading)
                                    .frame(height: NotchIslandGeometry.sectionLabelHeight)
                                    .notchStagger(1 + index + row.group, reduceMotion: reduceMotion)
                            }
                            HStack(spacing: 4) {
                                chatRow(row)
                                if let agents = row.subagents, !agents.isEmpty {
                                    NotchIslandSubagentButton(model: model, parent: row, count: agents.count)
                                }
                            }
                            .id(row.id)
                            .notchStagger(2 + index + row.group, reduceMotion: reduceMotion)
                            if model.expandedParentId == row.id {
                                ForEach(row.subagents ?? []) { child in
                                    chatRow(child)
                                        .padding(.leading, CGFloat(min(5, child.depth ?? 1)) * 16)
                                        .overlay(alignment: .leading) {
                                            Rectangle().fill(NotchIslandPalette.branch).frame(width: 1)
                                                .padding(.leading, 17)
                                        }
                                }
                            }
                        }
                    }
                }
                .onAppear {
                    if let id = model.expandedParentId { proxy.scrollTo(id, anchor: .top) }
                }
                .onChange(of: model.expandedParentId) { id in
                    if let id { proxy.scrollTo(id, anchor: .top) }
                }
            }
        }
    }

    private func chatRow(_ row: NotchIslandSnapshot.Row) -> some View {
        NotchIslandChatRow(
            row: row,
            icon: model.icon(for: row),
            labels: model.labels,
            reduceMotion: model.reduceMotion,
            open: { model.onOpenChat(row.id) }
        )
        .onHover { inside in
            if inside {
                model.hoveredThreadId = row.id
            } else if model.hoveredThreadId == row.id {
                model.hoveredThreadId = nil
            }
        }
    }

    private func sectionTitle(_ group: Int) -> String {
        switch group {
        case 0: model.labels.needsYouTitle
        case 1: model.labels.stateWorking
        case 2: model.labels.stateFailed
        default: model.labels.readyForReview
        }
    }
}

@available(macOS 13.0, *)
struct NotchIslandSubagentButton: View {
    @ObservedObject var model: NotchIslandModel
    let parent: NotchIslandSnapshot.Row
    let count: Int

    var body: some View {
        let expanded = !model.isChatDocked && model.expandedParentId == parent.id
        Button { model.onToggleSubagents(parent.id) } label: {
            HStack(spacing: 5) {
                if let state = parent.subagentState, state != .idle {
                    NotchIslandTrailingGlyph(state: state, reduceMotion: model.reduceMotion)
                }
                Text(model.labels.subagents)
                    .lineLimit(1)
                Text(verbatim: "\(count)" + (parent.hasMoreSubagents == true ? "+" : "")).monospacedDigit()
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
            }
            .notchIslandSecondaryButton()
            .frame(maxWidth: 142)
        }
        .buttonStyle(NotchIslandPressStyle())
        .help(parent.subagentState.map(model.labels.status) ?? model.labels.subagents)
    }
}
