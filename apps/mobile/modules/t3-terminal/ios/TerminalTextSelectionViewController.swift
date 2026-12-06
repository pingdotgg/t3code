import T3NativeLocalization
import UIKit

final class TerminalTextSelectionViewController: UIViewController {
  private let text: String
  private let font: UIFont

  init(text: String, font: UIFont) {
    self.text = text
    self.font = font
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) {
    return nil
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = T3NativeStrings.text("Terminal text")
    view.backgroundColor = .systemBackground

    navigationItem.leftBarButtonItem = UIBarButtonItem(
      title: T3NativeStrings.text("Copy All"), style: .plain, target: self, action: #selector(copyAll))
    navigationItem.rightBarButtonItem = UIBarButtonItem(
      barButtonSystemItem: .done, target: self, action: #selector(close))

    let textView = UITextView()
    textView.text = text
    textView.font = font
    textView.textColor = .label
    textView.backgroundColor = .systemBackground
    textView.isEditable = false
    textView.isSelectable = true
    // Login flows print auth URLs; tapping one opens it.
    textView.dataDetectorTypes = .link
    textView.accessibilityLabel = T3NativeStrings.text("Terminal output")
    textView.textContainerInset = UIEdgeInsets(top: 16, left: 12, bottom: 16, right: 12)
    textView.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(textView)

    NSLayoutConstraint.activate([
      textView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
      textView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
      textView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      textView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
    ])
  }

  @objc
  private func copyAll() {
    UIPasteboard.general.string = text
    close()
  }

  @objc
  private func close() {
    dismiss(animated: !UIAccessibility.isReduceMotionEnabled)
  }
}
