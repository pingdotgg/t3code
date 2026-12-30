import SwiftUI

@available(macOS 13.0, *)
struct NotchIslandAlert: View {
    @ObservedObject var model: NotchIslandModel
    let row: NotchIslandSnapshot.Row

    var body: some View {
        Button {
            guard model.alertRow?.id == row.id, !model.isSuppressed else { return }
            model.onOpenChat(row.id)
        } label: {
            HStack(spacing: 10) {
                NotchIslandTrailingGlyph(state: row.state, reduceMotion: model.reduceMotion)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: row.title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(NotchIslandPalette.ink)
                    HStack(spacing: 5) {
                        Text(model.labels.status(row.state))
                            .foregroundStyle(NotchIslandPalette.status(row.state))
                            .layoutPriority(1)
                        if let project = row.project {
                            Text("·")
                            Text(verbatim: project)
                        }
                    }
                    .font(.system(size: 12))
                }
                .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(NotchIslandPalette.muted)
            .padding(.horizontal, 22)
            .padding(.bottom, 8)
            .frame(height: NotchIslandGeometry.alertHeight)
            .padding(.top, model.notchSize.height)
            .contentShape(Rectangle())
        }
        .buttonStyle(NotchIslandPressStyle())
    }
}

@available(macOS 13.0, *)
struct NotchIslandGlow: View {
    let shape: NotchIslandShape
    let pulse: Bool
    @State private var bright = false

    var body: some View {
        shape.stroke(
            LinearGradient(
                colors: [.cyan, NotchIslandPalette.info, .purple],
                startPoint: .leading, endPoint: .trailing
            ),
            lineWidth: 1
        )
        .shadow(color: NotchIslandPalette.info, radius: 4)
        .opacity(bright && pulse ? 0.9 : 0.42)
        .animation(pulse ? .easeInOut(duration: 0.75).repeatCount(4, autoreverses: true) : nil, value: bright)
        .task(id: pulse) { bright = pulse }
    }
}
