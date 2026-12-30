// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import SwiftUI

@available(macOS 13.0, *)
enum NotchIslandMotion {
    /// Opening swells with a touch of overshoot; closing settles without any, so
    /// the outline never dips below the camera housing on the way back.
    static let open = Animation.spring(response: 0.34, dampingFraction: 0.89)
    static let close = Animation.spring(response: 0.3, dampingFraction: 1.0)
    /// The closed ears' icon and count: gone at once when opening, back after
    /// the outline has mostly shrunk when closing.
    static let earsOut = Animation.easeOut(duration: 0.1)
    static let earsIn = Animation.easeOut(duration: 0.14).delay(0.1)
    /// Open content blurs out quickly when closing.
    static let contentOut = Animation.easeOut(duration: 0.12)
    /// Open content arrives in order (header, then each block) a beat after the
    /// outline starts to grow, so nothing shows clipped.
    static func stagger(_ index: Int) -> Animation {
        .spring(response: 0.3, dampingFraction: 0.9).delay(0.035 + Double(min(index, 5)) * 0.024)
    }

    static func respectingReduceMotion(_ animation: Animation, _ reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : animation
    }
}

/// AK Code's dark-theme tokens (`index.css`, the Paper app UI kit) and the
/// sidebar's status colours. The island itself is pure black so it reads as
/// one shape with the camera housing; everything on it uses the app's values.
@available(macOS 13.0, *)
enum NotchIslandPalette {
    static let surface = Color.black
    /// `--secondary` / `--muted`: the app's 4% white wash for quiet surfaces.
    static let wash = Color.white.opacity(0.04)
    /// `--color-appd-card`, for the one raised card.
    static let card = Color(hex: 0x141414)
    /// `--color-appd-line`.
    static let line = Color.white.opacity(0.07)
    /// `--color-appd-hover`.
    static let hover = Color.white.opacity(0.05)
    static let branch = Color.white.opacity(0.16)
    static let ink = Color(hex: 0xF5F5F5)
    /// `--muted-foreground`.
    static let muted = Color(hex: 0x8A8A8A)
    /// The running spinner's `text-muted-foreground/55`.
    static let spinner = Color(hex: 0x8A8A8A).opacity(0.75)
    static let brand = Color(hex: 0xFE8549)
    /// `--info` / `--color-text-accent`: the sidebar's unread-completion dot.
    static let info = Color(hex: 0x7B8CFF)
    static let success = Color(hex: 0x6EE7B7).opacity(0.9)

    /// `ThreadStatusPill` dark colours: `text-amber-300/90` and friends.
    static func status(_ state: NotchIslandSnapshot.RowState) -> Color {
        switch state {
        case .approval: Color(hex: 0xFCD34D).opacity(0.9)
        case .input: Color(hex: 0xA5B4FC).opacity(0.9)
        case .plan: Color(hex: 0xC4B5FD).opacity(0.9)
        case .working: Color(hex: 0x7DD3FC).opacity(0.8)
        case .done: Color(hex: 0x6EE7B7).opacity(0.9)
        case .failed: Color(hex: 0xF87171)
        case .idle: muted
        }
    }
}

@available(macOS 13.0, *)
extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}

/// Fills the panel; the island hangs from its top center. Everything outside
/// the island is transparent and does not take the pointer.
@available(macOS 13.0, *)
struct NotchIslandView: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        let presence = model.presence
        let size = model.islandSize
        let chat = presence == .chat
        let expanded = presence == .expanded || presence == .alert || chat
        let reduceMotion = model.reduceMotion
        let shape = NotchIslandShape(
            earRadius: expanded ? NotchIslandGeometry.openEarRadius : NotchIslandGeometry.closedEarRadius,
            bottomRadius: expanded
                ? NotchIslandGeometry.openBottomRadius
                : min(NotchIslandGeometry.closedBottomRadius, model.notchSize.height / 2)
        )
        let compactWidth = NotchIslandGeometry.islandSize(for: .compact, notch: model.notchSize, list: .empty).width
        let openWidth = NotchIslandGeometry.islandSize(for: .expanded, notch: model.notchSize, list: .empty).width
        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                shape.fill(NotchIslandPalette.surface)

                NotchIslandClosedEars(model: model)
                    .frame(width: compactWidth)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .opacity(presence == .compact || presence == .alert ? 1 : 0)
                    .animation(
                        NotchIslandMotion.respectingReduceMotion(
                            expanded ? NotchIslandMotion.earsOut : NotchIslandMotion.earsIn,
                            reduceMotion
                        ),
                        value: presence
                    )

                if presence == .alert, let row = model.alertRow {
                    NotchIslandAlert(model: model, row: row)
                        .frame(width: size.width, height: size.height)
                        .transition(.identity)
                } else if chat {
                    VStack(spacing: 0) {
                        NotchIslandChatTopRow(model: model)
                            .notchStagger(0, reduceMotion: reduceMotion)
                        NotchIslandChatView(model: model)
                            .id(model.chatThreadId)
                            .padding(.horizontal, 6)
                            .padding(.top, NotchIslandGeometry.contentTop + 4)
                            .padding(.bottom, NotchIslandGeometry.bottomPadding + 2)
                            .notchStagger(1, reduceMotion: reduceMotion)
                    }
                    .padding(.horizontal, NotchIslandGeometry.contentInset)
                    .frame(width: size.width, height: size.height, alignment: .top)
                    .transition(
                        .asymmetric(
                            insertion: .identity,
                            removal: AnyTransition.notchBlurFade.animation(
                                NotchIslandMotion.respectingReduceMotion(NotchIslandMotion.contentOut, reduceMotion)
                            )
                        )
                    )
                } else if expanded {
                    VStack(spacing: 0) {
                        NotchIslandOpenHeader(model: model)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                            .notchStagger(0, reduceMotion: reduceMotion)
                            .padding(.bottom, NotchIslandGeometry.contentTop)
                        // Keep playback buttons under the pointer as chats arrive or finish.
                        if let sony = model.snapshot.sony {
                            NotchIslandSonyView(model: model, sony: sony, reduceMotion: reduceMotion)
                                .id(sony.environmentId)
                                .notchStagger(1, reduceMotion: reduceMotion)
                        } else if model.snapshot.mediaControls == true {
                            NotchIslandMediaView(labels: model.labels, reduceMotion: reduceMotion)
                                .frame(height: NotchIslandGeometry.mediaHeight)
                                .notchStagger(1, reduceMotion: reduceMotion)
                        }
                        let listHeight = NotchIslandGeometry.listHeight(model.listShape)
                        if listHeight > 0 {
                            NotchIslandSidebarContent(model: model)
                                .frame(height: listHeight)
                        }
                    }
                    .padding(.bottom, NotchIslandGeometry.bottomPadding)
                    .padding(.horizontal, NotchIslandGeometry.contentInset)
                    // Laid out at the final width from the first frame, so nothing reflows
                    // while the outline grows around it.
                    .frame(width: openWidth)
                    .transition(
                        .asymmetric(
                            insertion: .identity,
                            removal: AnyTransition.notchBlurFade.animation(
                                NotchIslandMotion.respectingReduceMotion(NotchIslandMotion.contentOut, reduceMotion)
                            )
                        )
                    )
                }
            }
            .frame(width: size.width, height: size.height, alignment: .top)
            // One stable hit target across hover expansion, even if the timer
            // fires between mouse-down and mouse-up. Never cover list or chat controls.
            .overlay(alignment: .top) {
                if presence == .compact || presence == .expanded {
                    Button(action: model.openLead) {
                        Color.clear.frame(height: model.notchSize.height).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(model.leadRow?.title ?? model.idleAudioLabel ?? model.labels.chats)
                }
            }
            .clipShape(shape)
            // A tight, dark shadow only when open: a wide soft one reads as a grey
            // haze and makes the black look washed out.
            .shadow(color: .black.opacity(expanded ? 0.45 : 0), radius: 12, y: 4)
            .overlay {
                if (presence == .alert || presence == .compact), model.snapshot.lead == .needsYou {
                    NotchIslandGlow(shape: shape, pulse: presence == .alert && !reduceMotion)
                        .id(model.alertThreadId)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .opacity(presence == .hidden ? 0 : 1)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(
            NotchIslandMotion.respectingReduceMotion(expanded ? NotchIslandMotion.open : NotchIslandMotion.close, reduceMotion),
            value: presence
        )
        .animation(
            NotchIslandMotion.respectingReduceMotion(NotchIslandMotion.open, reduceMotion),
            value: model.listShape
        )
        .transaction { transaction in
            if reduceMotion {
                transaction.animation = nil
                transaction.disablesAnimations = true
            }
        }
        .environment(\.colorScheme, .dark)
    }
}

// MARK: - Shared pieces

/// The AK Code mark, drawn from the app's logo so it takes the island's ink.
@available(macOS 13.0, *)
@MainActor
enum NotchIslandBrand {
    static let logo: NSImage? = {
        let markup = ##"<svg width="96" height="56" viewBox="15 37 96 56" xmlns="http://www.w3.org/2000/svg"><path fill="#000" fill-rule="evenodd" d="M32.3 37H44.76L61.53 93H48.3L44.5 80.5H32.56L28.76 93H15.53L32.3 37ZM38.53 50.8L34.45 70.5H42.61L38.53 50.8ZM66.8 37H79.6V60.2L95.8 37H109.4L91.2 62.4L109.92 93H95.6L82.3 70.4L79.6 73.6V93H66.8V37Z"/></svg>"##
        let image = NSImage(data: Data(markup.utf8))
        image?.isTemplate = true
        return image
    }()
}

/// The open island's row level with the notch, like the sidebar's header:
/// the AK Code mark and name on the left, a quiet summary on the right.
@available(macOS 13.0, *)
private struct NotchIslandOpenHeader: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        HStack(spacing: 0) {
            HStack(spacing: 7) {
                if let logo = NotchIslandBrand.logo {
                    Image(nsImage: logo)
                        .renderingMode(.template)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(height: 12)
                }
                Text("AK Code")
                    .font(.system(size: 13, weight: .medium))
            }
            .foregroundStyle(NotchIslandPalette.ink)
            .padding(.leading, 10)
            Spacer(minLength: 0)
            NotchIslandSummary(model: model).padding(.trailing, 10)
        }
        .frame(height: model.notchSize.height)
    }
}

/// Keep each control on its own side of the camera housing.
@available(macOS 13.0, *)
private struct NotchIslandChatTopRow: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        HStack(spacing: 0) {
            Button(action: model.onShowChatList) {
                HStack(spacing: 3) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10, weight: .semibold))
                    Text(model.labels.chats)
                        .font(.system(size: 13, weight: .medium))
                }
                .foregroundStyle(NotchIslandPalette.ink.opacity(0.8))
                .padding(.leading, 8)
                .frame(height: model.notchSize.height)
                .contentShape(Rectangle())
            }
            .buttonStyle(NotchIslandPressStyle())
            Spacer(minLength: 0)
            if let family = model.chatFamily, let agents = family.subagents, !agents.isEmpty {
                if family.id == model.chatThreadId {
                    NotchIslandSubagentButton(model: model, parent: family, count: agents.count)
                } else {
                    Button { model.onOpenChat(family.id) } label: {
                        Label(family.title, systemImage: "arrow.turn.up.left")
                            .lineLimit(1)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(NotchIslandPalette.ink)
                            .padding(.trailing, 8)
                            .frame(maxWidth: (model.islandSize.width - model.notchSize.width) / 2 - 20,
                                   alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(NotchIslandPressStyle())
                    .help(family.title)
                }
            } else {
                NotchIslandSummary(model: model).padding(.trailing, 10)
            }
        }
        .frame(height: model.notchSize.height)
    }
}

/// "2 need you", like the Inbox greeting's "2 tasks to do".
@available(macOS 13.0, *)
private struct NotchIslandSummary: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View { summary }

    @ViewBuilder
    private var summary: some View {
        let snapshot = model.snapshot
        if snapshot.needsYou > 0 {
            summaryLine(snapshot.needsYou, model.labels.needYou) {
                NotchIslandDot(color: NotchIslandPalette.status(.approval))
            }
        } else if snapshot.working > 0 {
            summaryLine(snapshot.working, model.labels.working) {
                NotchIslandSpinner(size: 11, reduceMotion: model.reduceMotion)
            }
        }
    }

    private func summaryLine<Mark: View>(_ value: Int, _ label: String, @ViewBuilder mark: () -> Mark) -> some View {
        HStack(spacing: 6) {
            mark()
            Text("\(value) \(label)")
                .font(.system(size: 12))
                .foregroundStyle(NotchIslandPalette.muted)
                .contentTransition(.numericText())
                .lineLimit(1)
        }
    }
}

@available(macOS 13.0, *)
struct NotchIslandGlyph: View {
    let icon: NSImage?
    let size: CGFloat

    var body: some View {
        Group {
            if let icon {
                Image(nsImage: icon)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
            } else {
                Circle()
                    .fill(NotchIslandPalette.muted.opacity(0.6))
                    .padding(size * 0.3)
            }
        }
        .frame(width: size, height: size)
    }
}

/// The sidebar's 6px `StatusDot`.
@available(macOS 13.0, *)
struct NotchIslandDot: View {
    let color: Color
    var size: CGFloat = 6

    var body: some View {
        Circle().fill(color).frame(width: size, height: size)
    }
}

/// `SidebarStatusTrailingGlyph`: the running spinner while working, the blue
/// unread dot when done, otherwise the state's dot.
@available(macOS 13.0, *)
struct NotchIslandTrailingGlyph: View {
    let state: NotchIslandSnapshot.RowState
    let reduceMotion: Bool

    var body: some View {
        Group {
            switch state {
            case .working:
                NotchIslandSpinner(size: 12, reduceMotion: reduceMotion)
            case .done:
                NotchIslandDot(color: NotchIslandPalette.info, size: 7)
            default:
                NotchIslandDot(color: NotchIslandPalette.status(state))
            }
        }
        .frame(width: 12, height: 12)
    }
}

/// `ThreadRunningSpinner`: a faint track and a rounded arc from 0.16 to 0.72.
@available(macOS 13.0, *)
struct NotchIslandSpinner: View {
    let size: CGFloat
    let reduceMotion: Bool
    var color: Color = NotchIslandPalette.spinner
    @State private var spinning = false

    var body: some View {
        let lineWidth = size * 2 / 15
        ZStack {
            Circle().stroke(color.opacity(0.22), lineWidth: lineWidth * 0.7)
            Circle()
                .trim(from: 0.16, to: 0.72)
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(spinning ? 360 : 0))
                .animation(
                    reduceMotion ? nil : .linear(duration: 1.1).repeatCount(2, autoreverses: false),
                    value: spinning
                )
        }
        .padding(lineWidth / 2)
        .frame(width: size, height: size)
        .task(id: reduceMotion) { spinning = !reduceMotion }
    }
}

/// A chat as the sidebar draws it: provider glyph, title, and a muted meta
/// line whose status is in the state's colour. What needs you gets the app's
/// small Review button; everything else its trailing status glyph.
@available(macOS 13.0, *)
struct NotchIslandChatRow: View {
    let row: NotchIslandSnapshot.Row
    let icon: NSImage?
    let labels: NotchIslandLabels
    let reduceMotion: Bool
    let open: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: open) {
            HStack(alignment: .top, spacing: 9) {
                NotchIslandGlyph(icon: icon, size: 15)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.title)
                        .font(.system(size: 13))
                        .foregroundStyle(NotchIslandPalette.ink)
                        .lineLimit(1)
                    HStack(spacing: 4) {
                        if let project = row.project {
                            Text(project)
                            Text("·")
                        }
                        Text(labels.status(row.state))
                            .foregroundStyle(NotchIslandPalette.status(row.state))
                    }
                    .font(.system(size: 12))
                    .foregroundStyle(NotchIslandPalette.muted)
                    .lineLimit(1)
                }
                Spacer(minLength: 8)
                Group {
                    if row.state.needsYou {
                        Text(labels.review).notchIslandSecondaryButton()
                    } else if row.state != .idle {
                        NotchIslandTrailingGlyph(state: row.state, reduceMotion: reduceMotion)
                            .padding(.trailing, 4)
                    }
                }
                .frame(height: 30)
            }
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .frame(height: NotchIslandGeometry.rowHeight, alignment: .top)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(hovering ? NotchIslandPalette.hover : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(NotchIslandPressStyle())
        .onHover { hovering = $0 }
    }
}

/// What the open island shows with no chats.
@available(macOS 13.0, *)
struct NotchIslandEmptyRow: View {
    @ObservedObject var model: NotchIslandModel

    var body: some View {
        HStack(spacing: 8) {
            Text(model.labels.empty)
                .font(.system(size: 13))
                .foregroundStyle(NotchIslandPalette.muted)
                .lineLimit(1)
            Spacer(minLength: 8)
            Button(model.labels.openApp) { model.onOpenApp() }
                .buttonStyle(NotchIslandSecondaryButtonStyle())
        }
        .padding(.horizontal, 10)
        .frame(height: NotchIslandGeometry.emptyHeight)
    }
}

/// The app's small secondary button ("Review", "Turn on"): a faint fill and
/// hairline, 8pt corners.
@available(macOS 13.0, *)
struct NotchIslandSecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .notchIslandSecondaryButton(pressed: configuration.isPressed)
    }
}

@available(macOS 13.0, *)
extension View {
    func notchIslandSecondaryButton(pressed: Bool = false) -> some View {
        font(.system(size: 12, weight: .medium))
            .foregroundStyle(NotchIslandPalette.ink)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(pressed ? 0.11 : 0.07))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.08))
                    )
            )
    }
}

/// Rows dim a touch while pressed, like the app's list items.
@available(macOS 13.0, *)
struct NotchIslandPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

/// Open content arrives in order, each block settling down from the notch.
@available(macOS 13.0, *)
private struct NotchIslandStagger: ViewModifier {
    let index: Int
    let reduceMotion: Bool
    @State private var shown: Bool

    init(index: Int, reduceMotion: Bool) {
        self.index = index
        self.reduceMotion = reduceMotion
        _shown = State(initialValue: reduceMotion)
    }

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .blur(radius: shown ? 0 : 3)
            .offset(y: shown ? 0 : -5)
            .onAppear {
                guard !shown else { return }
                withAnimation(reduceMotion ? nil : NotchIslandMotion.stagger(index)) { shown = true }
            }
    }
}

@available(macOS 13.0, *)
extension View {
    func notchStagger(_ index: Int, reduceMotion: Bool) -> some View {
        modifier(NotchIslandStagger(index: index, reduceMotion: reduceMotion))
    }
}

/// Content that blurs while it fades, so it never pops in or out sharply.
@available(macOS 13.0, *)
private struct NotchBlurFade: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        content.blur(radius: active ? 5 : 0).opacity(active ? 0 : 1)
    }
}

@available(macOS 13.0, *)
extension AnyTransition {
    static var notchBlurFade: AnyTransition {
        .modifier(active: NotchBlurFade(active: true), identity: NotchBlurFade(active: false))
    }
}
