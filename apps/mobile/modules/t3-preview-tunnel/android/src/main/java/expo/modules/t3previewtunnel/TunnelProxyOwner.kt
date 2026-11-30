package expo.modules.t3previewtunnel

/**
 * Android has one WebView proxy override for the whole app. It routes through the newest attached
 * tunnel view, a view that leaves hands it to the newest one still attached, and only the last one
 * leaving clears it, so no attached view is ever left loading loopback directly. Main thread only.
 */
internal class TunnelProxyOwner<View : Any>(
  /**
   * Points the override at the view's listener; false, leaving the override as it was,
   * on failure.
   */
  private val route: (View) -> Boolean,
  private val clear: () -> Unit
) {
  private val attached = ArrayList<View>()

  fun attach(view: View): Boolean {
    attached.remove(view)
    if (!route(view)) return false
    attached.add(view)
    return true
  }

  fun detach(view: View) {
    val wasNewest = attached.lastOrNull() === view
    if (!attached.remove(view) || !wasNewest) return
    val next = attached.lastOrNull()
    // A survivor that cannot be routed keeps the departing listener's override, which fails closed.
    if (next == null) clear() else route(next)
  }
}
