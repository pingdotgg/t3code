package expo.modules.t3nativecontrols

import android.content.Context
import android.view.View
import android.widget.EditText
import android.widget.TextView
import com.facebook.react.BaseReactPackage
import com.facebook.react.ViewManagerOnDemandReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.views.scroll.ReactScrollView
import com.facebook.react.views.scroll.ReactScrollViewManager

/** Replaces React Native's vertical scroll view; plugins/withAndroidScrollView.cjs adds it. */
class T3ScrollViewPackage : BaseReactPackage(), ViewManagerOnDemandReactPackage {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? = null

  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { emptyMap() }

  override fun getViewManagerNames(reactContext: ReactApplicationContext) =
    listOf(ReactScrollViewManager.REACT_CLASS)

  override fun createViewManager(
    reactContext: ReactApplicationContext,
    viewManagerName: String
  ): ViewManager<in Nothing, in Nothing>? =
    if (viewManagerName == ReactScrollViewManager.REACT_CLASS) T3ScrollViewManager() else null
}

private class T3ScrollViewManager : ReactScrollViewManager() {
  override fun createViewInstance(context: ThemedReactContext): ReactScrollView =
    T3ScrollView(context)
}

private class T3ScrollView(context: Context) : ReactScrollView(context) {
  // A long press focuses selectable text. Scrolling that into view under a still finger reads as a
  // drag and extends the selection. Inputs, controls and keyboard focus still scroll.
  override fun requestChildFocus(child: View, focused: View?) {
    val isText = focused is TextView && focused !is EditText && focused.isTextSelectable
    if (isText && isInTouchMode) {
      requestChildFocusWithoutScroll(child, focused)
    } else {
      super.requestChildFocus(child, focused)
    }
  }
}
