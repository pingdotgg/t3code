internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import PDFKit
internal import UIKit

final class HybridPdfView: HybridPdfViewSpec {
  typealias AllowedChildrenType = Never

  let view = PdfHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var url: String = ""
  var password: String = ""
  var initialPage: Double = 1

  private var loadedURL = ""
  private var appliedPassword = ""

  func afterUpdate() throws {
    if url != loadedURL {
      loadedURL = url
      appliedPassword = password
      view.load(urlString: url, password: password, initialPage: Int(initialPage))
    } else if password != appliedPassword {
      appliedPassword = password
      view.unlock(password: password, initialPage: Int(initialPage))
    }
  }

  func setOnLoadEnd(listener: (any Callback<(Double), Void>)?) throws {
    view.onLoadEnd = listener
  }

  func setOnPasswordRequired(listener: (any Callback<(Bool), Void>)?) throws {
    view.onPasswordRequired = listener
  }

  func setOnError(listener: (any Callback<(String), Void>)?) throws {
    view.onError = listener
  }

  func setOnLinkPress(listener: (any Callback<(String), Void>)?) throws {
    view.onLinkPress = listener
  }
}

final class PdfHostView: UIView, PDFViewDelegate {
  private let pdfView = PDFView()
  private var downloadTask: URLSessionDataTask?
  private var lockedDocument: PDFDocument?
  private var loadGeneration: UInt64 = 0

  var onLoadEnd: (any Callback<(Double), Void>)?
  var onPasswordRequired: (any Callback<(Bool), Void>)?
  var onError: (any Callback<(String), Void>)?
  var onLinkPress: (any Callback<(String), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    pdfView.autoScales = true
    pdfView.displayMode = .singlePageContinuous
    pdfView.displayDirection = .vertical
    pdfView.backgroundColor = .clear
    pdfView.delegate = self
    addSubview(pdfView)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    downloadTask?.cancel()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    pdfView.frame = bounds
  }

  func load(urlString: String, password: String, initialPage: Int) {
    downloadTask?.cancel()
    downloadTask = nil
    lockedDocument = nil
    pdfView.document = nil
    loadGeneration &+= 1
    let generation = loadGeneration

    guard !urlString.isEmpty, let url = URL(string: urlString) else { return }

    if url.isFileURL {
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let data = try? Data(contentsOf: url)
        DispatchQueue.main.async {
          guard let self, self.loadGeneration == generation else { return }
          guard let data else {
            self.onError?.callAndForget("Could not read PDF file.")
            return
          }
          self.openDocument(data: data, password: password, initialPage: initialPage)
        }
      }
      return
    }

    let task = URLSession.shared.dataTask(with: url) { [weak self] data, response, error in
      DispatchQueue.main.async {
        guard let self, self.loadGeneration == generation else { return }
        if let error = error as NSError?, error.code == NSURLErrorCancelled { return }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
          self.onError?.callAndForget("HTTP \(http.statusCode)")
          return
        }
        guard let data, error == nil else {
          // Empty: the JS side shows its localized load error instead of a transport message.
          self.onError?.callAndForget("")
          return
        }
        self.openDocument(data: data, password: password, initialPage: initialPage)
      }
    }
    downloadTask = task
    task.resume()
  }

  func unlock(password: String, initialPage: Int) {
    guard let document = lockedDocument else { return }
    guard !password.isEmpty else {
      onPasswordRequired?.callAndForget(false)
      return
    }
    if document.unlock(withPassword: password) {
      lockedDocument = nil
      present(document: document, initialPage: initialPage)
    } else {
      onPasswordRequired?.callAndForget(true)
    }
  }

  private func openDocument(data: Data, password: String, initialPage: Int) {
    guard let document = PDFDocument(data: data) else {
      onError?.callAndForget("The PDF could not be opened. It may be damaged.")
      return
    }
    if document.isLocked {
      if !password.isEmpty && document.unlock(withPassword: password) {
        present(document: document, initialPage: initialPage)
      } else {
        lockedDocument = document
        onPasswordRequired?.callAndForget(!password.isEmpty)
      }
      return
    }
    present(document: document, initialPage: initialPage)
  }

  private func present(document: PDFDocument, initialPage: Int) {
    pdfView.document = document
    pdfView.autoScales = true
    let count = document.pageCount
    if count > 0 {
      let targetIndex = max(0, min(count - 1, initialPage - 1))
      if let page = document.page(at: targetIndex) {
        pdfView.go(to: page)
      }
    }
    onLoadEnd?.callAndForget(Double(count))
  }

  func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
    if let onLinkPress {
      onLinkPress.callAndForget(url.absoluteString)
      return
    }
    if let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) {
      UIApplication.shared.open(url)
    }
  }
}
