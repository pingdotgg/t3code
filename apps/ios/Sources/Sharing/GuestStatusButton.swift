import UIKit

final class GuestStatusButton: UIButton {
    private var raw: JSON = .null
    private var expiry: Task<Void, Never>?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        accessibilityHint = String(localized: "Review guest access and messages.")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { expiry?.cancel() }

    func display(_ thread: ThreadSummary) {
        let next = thread.raw["guestShare"]
        guard next != raw else { return }
        raw = next
        refresh()
    }

    private func refresh() {
        expiry?.cancel()
        guard let share = GuestShare(raw) else { isHidden = true; return }
        isHidden = false
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "person.2")
        config.imagePadding = 8
        config.title = share.pending.isEmpty ? share.label : String(localized: "Review guest messages (\(share.pending.count))")
        config.titleLineBreakMode = .byTruncatingTail
        config.baseForegroundColor = share.pending.isEmpty ? .secondaryLabel : .systemOrange
        configuration = config
        let delay = share.expires.timeIntervalSinceNow
        guard delay > 0 else { return }
        expiry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            self?.refresh()
        }
    }
}
