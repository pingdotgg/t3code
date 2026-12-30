// SPDX-License-Identifier: GPL-3.0-only
// Adapted from TheBoredTeam/boring.notch at b7611bbf32c627a3427408fc142486900d71a23f.
// HoverButton.swift, created by Kraigo on 04.09.2024.
// NotchHomeView.swift, created by Hugo Persson on 2024-08-18,
// modified by Harsh Vardhan Goswami, Richard Kunkli and Mustafa Ramadan.
// AK Code, 2026-12-30: macOS 13, Reduce Motion, accessible sliders, local artwork
// and shared controls for Mac playback and Sony speakers. See COPYING.

import AppKit
import ImageIO
import SwiftUI

@available(macOS 13.0, *)
struct IslandHoverButton: View {
    let icon: String
    let label: String
    var scale: Image.Scale = .medium
    let action: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovering = false

    var body: some View {
        let size: CGFloat = scale == .large ? 40 : 30
        Button(action: action) {
            Capsule()
                .fill(isHovering ? Color.gray.opacity(0.25) : .clear)
                .frame(width: size, height: size)
                .overlay {
                    Image(systemName: icon)
                        .foregroundColor(.white)
                        .contentTransition(.opacity)
                        .font(.system(size: scale == .large ? 21 : 14, weight: .medium))
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) {
                isHovering = hovering
            }
        }
        .help(label)
        .accessibilityLabel(Text(label))
    }
}

@available(macOS 13.0, *)
struct IslandAlbumArt: View {
    let artwork: Data?
    let playing: Bool
    var fallback = "music.note"
    @State private var cover: CGImage?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            if let cover {
                if playing {
                    image(cover)
                        .scaleEffect(x: 1.3, y: 1.4)
                        .rotationEffect(.degrees(92))
                        .blur(radius: 18)
                        .opacity(0.45)
                }
                image(cover)
            } else {
                RoundedRectangle(cornerRadius: 11).fill(NotchIslandPalette.info.opacity(0.17))
                    .overlay {
                        Image(systemName: fallback)
                            .font(.system(size: 27, weight: .medium))
                            .foregroundStyle(NotchIslandPalette.info)
                    }
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .scaleEffect(playing ? 1 : 0.85)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: playing)
        .accessibilityHidden(true)
        .task(id: artwork) {
            cover = nil
            guard let artwork else { return }
            let image = await Self.thumbnail(artwork)
            if !Task.isCancelled { cover = image }
        }
    }

    private func image(_ cover: CGImage) -> some View {
        Image(decorative: cover, scale: 2)
            .resizable()
            .aspectRatio(contentMode: .fill)
            .clipShape(RoundedRectangle(cornerRadius: 11))
    }

    // Only use small thumbnails of artwork already supplied by the local player.
    private nonisolated static func thumbnail(_ data: Data) async -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                       kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: 192] as CFDictionary
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options)
    }
}

@available(macOS 13.0, *)
struct IslandCustomSlider: View {
    let value: Double
    let range: ClosedRange<Double>
    let label: String
    var voiceValue: (Double) -> String
    var step: Double
    var onDragChange: ((Double) -> Void)?
    let onValueChange: (Double) -> Void
    @GestureState private var dragging: Double?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var enabled

    private func clamped(_ value: Double) -> Double {
        min(max(value, range.lowerBound), range.upperBound)
    }

    var body: some View {
        GeometryReader { geometry in
            let width = max(1, geometry.size.width)
            let height = CGFloat(dragging != nil ? 9 : 5)
            let rangeSpan = range.upperBound - range.lowerBound
            let progress = rangeSpan == 0 ? 0 : (clamped(dragging ?? value) - range.lowerBound) / rangeSpan
            let position: (CGFloat) -> Double = { x in
                clamped(range.lowerBound + Double(x / width) * rangeSpan)
            }
            ZStack(alignment: .leading) {
                Rectangle().fill(.gray.opacity(0.35))
                Rectangle().fill(.white).frame(width: width * progress)
            }
            .frame(height: height)
            .clipShape(Capsule())
            .frame(height: geometry.size.height)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($dragging) { gesture, current, _ in
                        if enabled { current = position(gesture.location.x) }
                    }
                    .onChanged { gesture in
                        if enabled { onDragChange?(position(gesture.location.x)) }
                    }
                    .onEnded { gesture in
                        if enabled { onValueChange(position(gesture.location.x)) }
                    }
            )
            .animation(reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.7), value: dragging != nil)
        }
        .opacity(enabled ? 1 : 0.45)
        .accessibilityElement()
        .accessibilityLabel(Text(label))
        .accessibilityValue(Text(voiceValue(dragging ?? value)))
        .accessibilityAdjustableAction { direction in
            if enabled { onValueChange(clamped(value + (direction == .increment ? step : -step))) }
        }
        .help(label)
    }
}

@available(macOS 13.0, *)
struct IslandMusicSlider: View {
    let label: String
    let elapsed: Double
    let duration: Double
    let timestamp: Date
    let rate: Double
    let seek: ((Double) -> Void)?

    var body: some View {
        TimelineView(.animation(minimumInterval: 1, paused: rate == 0)) { context in
            let delta = context.date.timeIntervalSince(timestamp)
            let value = min(max(elapsed + delta * rate, 0), duration)
            HStack(spacing: 7) {
                Text(timeString(value))
                IslandCustomSlider(value: value, range: 0...duration, label: label,
                                   voiceValue: timeString, step: 5) { seek?($0) }
                    .disabled(seek == nil)
                Text(timeString(duration))
            }
            .font(.system(size: 11, weight: .medium).monospacedDigit())
            .foregroundStyle(.secondary)
        }
        .frame(height: 16)
    }

    private func timeString(_ seconds: Double) -> String {
        let totalMinutes = Int(seconds) / 60
        let remainingSeconds = Int(seconds) % 60
        let hours = totalMinutes / 60
        let minutes = totalMinutes % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, remainingSeconds)
        }
        return String(format: "%d:%02d", minutes, remainingSeconds)
    }
}
