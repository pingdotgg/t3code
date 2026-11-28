internal import Foundation
internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridT3UIKit: HybridT3UIKitSpec {
  @MainActor private static var sheet: SheetController?

  func dismiss() throws {
    DispatchQueue.main.async {
      UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
  }

  func hideFlippedScrollEdgeEffects() throws {
    DispatchQueue.main.async {
      guard #available(iOS 26.0, *) else { return }
      for scene in UIApplication.shared.connectedScenes {
        for window in (scene as? UIWindowScene)?.windows ?? [] {
          Self.hideEdgeEffects(in: window, flipped: false)
        }
      }
    }
  }

  @available(iOS 26.0, *)
  private static func hideEdgeEffects(in view: UIView, flipped ancestorFlipped: Bool) {
    // Nitro may flip a wrapper rather than the scroll view itself, so the flag flows down.
    let flipped = ancestorFlipped || view.layer.transform.m22 < 0 || view.transform.d < 0
    if flipped, let scrollView = view as? UIScrollView {
      scrollView.topEdgeEffect.isHidden = true
      scrollView.bottomEdgeEffect.isHidden = true
    }
    for subview in view.subviews { hideEdgeEffects(in: subview, flipped: flipped) }
  }

  func presentSheet(
    content: any HybridViewControllerSpec, title: String, searchPlaceholder: String,
    filters: [SheetFilter], onSearchTextChanged: any Callback<(String), Void>,
    onFilterChanged: any Callback<(String, Bool), Void>, onDismiss: any Callback<(), Void>
  ) throws {
    guard let hybrid = content as? HybridViewController else {
      throw RuntimeError("presentSheet needs a react-nitro-renderer ViewController")
    }
    DispatchQueue.main.async { MainActor.assumeIsolated {
      let sheet = SheetController(
        root: hybrid.viewController, title: title, searchPlaceholder: searchPlaceholder,
        filters: filters, onSearchTextChanged: onSearchTextChanged,
        onFilterChanged: onFilterChanged, onDismiss: onDismiss)
      Self.sheet = sheet
      sheet.present()
    } }
  }

  func setSheetFilters(filters: [SheetFilter]) throws {
    DispatchQueue.main.async { MainActor.assumeIsolated { Self.sheet?.setFilters(filters) } }
  }

  func dismissSheet() throws {
    DispatchQueue.main.async { MainActor.assumeIsolated { Self.sheet?.dismiss() } }
  }

  func chooseOption(title: String, options: [ChoiceOption]) throws -> any Promise<Double> {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return -1 }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Double, Never>) in
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        for (index, option) in options.enumerated() {
          let action = UIAlertAction(title: option.title, style: .default) { _ in
            continuation.resume(returning: Double(index))
          }
          action.setValue(option.selected, forKey: "checked")
          alert.addAction(action)
        }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in
          continuation.resume(returning: -1)
        })
        presenter.present(alert, animated: true)
      }
    }
  }
}

@MainActor
private func topViewController() -> UIViewController? {
  let window = UIApplication.shared.connectedScenes
    .compactMap { ($0 as? UIWindowScene)?.keyWindow }
    .first
  var top = window?.rootViewController
  while let presented = top?.presentedViewController { top = presented }
  return top
}

/// A page sheet around a Nitro view controller: system close button, search field and filter menu
/// in the navigation bar (iOS 26 moves them into its toolbars), medium and large detents.
@MainActor
private final class SheetController: NSObject, UISearchResultsUpdating,
  UIAdaptivePresentationControllerDelegate
{
  private let root: UIViewController
  private let navigation: UINavigationController
  private let search = UISearchController(searchResultsController: nil)
  private let filterButton = UIBarButtonItem()
  private var filters: [SheetFilter]
  private let onSearchTextChanged: any Callback<(String), Void>
  private let onFilterChanged: any Callback<(String, Bool), Void>
  private let onDismiss: any Callback<(), Void>

  init(
    root: UIViewController, title: String, searchPlaceholder: String, filters: [SheetFilter],
    onSearchTextChanged: any Callback<(String), Void>,
    onFilterChanged: any Callback<(String, Bool), Void>, onDismiss: any Callback<(), Void>
  ) {
    self.root = root
    // A controller can sit in one navigation stack at a time; reopening reuses the content.
    root.navigationController?.setViewControllers([], animated: false)
    navigation = UINavigationController(rootViewController: root)
    self.filters = filters
    self.onSearchTextChanged = onSearchTextChanged
    self.onFilterChanged = onFilterChanged
    self.onDismiss = onDismiss
    super.init()
    root.title = title
    root.navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.dismiss() })
    filterButton.image = UIImage(systemName: "line.3.horizontal.decrease")
    root.navigationItem.rightBarButtonItem = filterButton
    search.searchResultsUpdater = self
    search.obscuresBackgroundDuringPresentation = false
    search.searchBar.placeholder = searchPlaceholder
    root.navigationItem.searchController = search
    root.navigationItem.hidesSearchBarWhenScrolling = false
    navigation.modalPresentationStyle = .pageSheet
    if let sheet = navigation.sheetPresentationController {
      sheet.detents = [.medium(), .large()]
      sheet.prefersGrabberVisible = true
      sheet.prefersScrollingExpandsWhenScrolledToEdge = false
    }
    navigation.presentationController?.delegate = self
    setFilters(filters)
  }

  func present() {
    topViewController()?.present(navigation, animated: true)
  }

  func dismiss() {
    navigation.dismiss(animated: true) { [onDismiss] in onDismiss.callAndForget(()) }
  }

  func setFilters(_ next: [SheetFilter]) {
    filters = next
    filterButton.image = UIImage(
      systemName: next.contains(where: \.on)
        ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
    filterButton.menu = UIMenu(children: next.map { filter in
      UIAction(title: filter.title, state: filter.on ? .on : .off) { [weak self] _ in
        self?.onFilterChanged.callAndForget((filter.id, !filter.on))
      }
    })
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged.callAndForget((searchController.searchBar.text ?? ""))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onDismiss.callAndForget(())
  }
}
