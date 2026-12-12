internal import UIKit

/// The first label measured in each system font weight and the first SF Symbol drawn each load
/// fonts and the symbol catalog, which took tens of milliseconds inside the first thread row's
/// bind. Both are process-wide and thread-safe to load, so launch pays for them off the main thread.
public enum T3RenderWarmup {
  public static func start() {
    DispatchQueue.global(qos: .userInitiated).async {
      let paragraph = NSMutableParagraphStyle()
      paragraph.minimumLineHeight = 23
      paragraph.maximumLineHeight = 23
      let bounds = CGSize(width: 320, height: CGFloat.greatestFiniteMagnitude)
      for weight in [UIFont.Weight.regular, .medium, .bold] {
        let text = NSAttributedString(
          string: "Ag",
          attributes: [.font: UIFont.systemFont(ofSize: 16, weight: weight), .paragraphStyle: paragraph])
        _ = text.boundingRect(with: bounds, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
      }
      let configuration = UIImage.SymbolConfiguration(pointSize: 13, weight: .regular)
      guard let symbol = UIImage(systemName: "checkmark.circle", withConfiguration: configuration) else { return }
      let format = UIGraphicsImageRendererFormat()
      format.opaque = false
      _ = UIGraphicsImageRenderer(size: symbol.size, format: format).image { _ in
        symbol.withTintColor(.black, renderingMode: .alwaysOriginal).draw(at: .zero)
      }
    }
  }
}
