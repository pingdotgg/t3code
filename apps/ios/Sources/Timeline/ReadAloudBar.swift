import UIKit

final class ReadAloudBar: UIStackView {
    private let toggle = UIButton(type: .system)
    private let current = UIButton(type: .system)
    private let speed = UIButton(type: .system)
    private let stop = UIButton(type: .system)
    private var paused = false
    private var loading = false
    private var unavailable = false
    var away = false {
        didSet { if away != oldValue { updateLabel() } }
    }

    init(player: ReadAloud, jump: @escaping () -> Void) {
        super.init(frame: .zero)
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 0, leading: 10, bottom: 0, trailing: 10)
        for button in [toggle, current, speed, stop] {
            addArrangedSubview(button)
            button.tintColor = .label
        }
        for button in [toggle, stop] { button.widthAnchor.constraint(equalToConstant: 44).isActive = true }
        speed.widthAnchor.constraint(equalToConstant: 68).isActive = true
        current.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        let height = heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .init(999)
        height.isActive = true
        toggle.addAction(UIAction { [weak player] _ in
            player?.toggle()
        }, for: .touchUpInside)
        current.contentHorizontalAlignment = .leading
        current.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        current.accessibilityLabel = String(localized: "Jump to current")
        current.addAction(UIAction { [weak player] _ in
            if player?.voiceUnavailable == true { player?.toggle() } else { jump() }
        }, for: .touchUpInside)
        speed.titleLabel?.font = .monospacedDigitSystemFont(ofSize: 16, weight: .medium)
        speed.accessibilityLabel = String(localized: "Playback speed")
        speed.showsMenuAsPrimaryAction = true
        stop.setImage(UIImage(systemName: "xmark"), for: .normal)
        stop.accessibilityLabel = String(localized: "Stop reading")
        stop.addAction(UIAction { [weak player] _ in player?.stop() }, for: .touchUpInside)
        update(player)
    }

    required init(coder: NSCoder) { fatalError() }

    private func updateLabel() {
        var label = UIButton.Configuration.plain()
        label.image = UIImage(systemName: unavailable ? "exclamationmark.triangle" : away ? "scope" : "speaker.wave.2")
        label.preferredSymbolConfigurationForImage = .init(textStyle: .subheadline)
        label.imagePadding = 6
        let status = unavailable ? String(localized: "Voice unavailable")
            : paused ? String(localized: "Paused")
            : loading ? String(localized: "Preparing audio…") : String(localized: "Reading aloud")
        label.title = unavailable ? String(localized: "Use system voice")
            : away && !loading ? String(localized: "Jump to current") : status
        label.titleLineBreakMode = .byTruncatingTail
        current.accessibilityLabel = unavailable ? String(localized: "Use system voice") : String(localized: "Jump to current")
        current.accessibilityValue = status
        current.configuration = label
    }

    func update(_ player: ReadAloud) {
        paused = player.paused
        loading = player.loading
        unavailable = player.voiceUnavailable
        toggle.accessibilityLabel = player.toggleTitle
        toggle.setImage(player.toggleImage, for: .normal)
        updateLabel()
        speed.setTitle(ReadAloudPreferences.speedLabel, for: .normal)
        speed.accessibilityValue = ReadAloudPreferences.speedLabel
        speed.menu = ReadAloudPreferences.speedMenu()
    }
}
