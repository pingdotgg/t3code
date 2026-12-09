import UIKit

final class ReadAloudBar: UIStackView {
    private let toggle = UIButton(type: .system)
    private let current = UIButton(type: .system)
    private let speed = UIButton(type: .system)
    private let stop = UIButton(type: .system)
    private var paused = false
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
            guard let player else { return }
            if player.paused { player.resume() } else { player.pause() }
        }, for: .touchUpInside)
        current.contentHorizontalAlignment = .leading
        current.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        current.accessibilityLabel = String(localized: "Jump to current")
        current.addAction(UIAction { _ in jump() }, for: .touchUpInside)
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
        label.image = UIImage(systemName: away ? "scope" : "speaker.wave.2")
        label.preferredSymbolConfigurationForImage = .init(textStyle: .subheadline)
        label.imagePadding = 6
        let status = paused ? String(localized: "Paused") : String(localized: "Reading aloud")
        label.title = away ? String(localized: "Jump to current") : status
        label.titleLineBreakMode = .byTruncatingTail
        current.accessibilityValue = status
        current.configuration = label
    }

    func update(_ player: ReadAloud) {
        paused = player.paused
        toggle.accessibilityLabel = paused ? String(localized: "Resume reading") : String(localized: "Pause reading")
        toggle.setImage(UIImage(systemName: paused ? "play.fill" : "pause.fill"), for: .normal)
        updateLabel()
        speed.setTitle(ReadAloudPreferences.speedLabel, for: .normal)
        speed.accessibilityValue = ReadAloudPreferences.speedLabel
        speed.menu = ReadAloudPreferences.speedMenu { [weak player, weak self] in
            guard let player else { return }
            player.changeSpeed()
            self?.update(player)
        }
    }
}
