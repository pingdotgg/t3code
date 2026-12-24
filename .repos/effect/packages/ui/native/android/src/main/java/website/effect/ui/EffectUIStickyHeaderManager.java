package website.effect.ui;

import androidx.annotation.NonNull;
import com.facebook.react.uimanager.ThemedReactContext;
import com.facebook.react.views.view.ReactViewGroup;
import com.facebook.react.views.view.ReactViewManager;

// Fabric's interop layer gives the view a plain view shadow node, so a view
// manager is all Android needs.
public final class EffectUIStickyHeaderManager extends ReactViewManager {
  @NonNull
  @Override
  public String getName() {
    return "EffectUIStickyHeader";
  }

  @NonNull
  @Override
  public ReactViewGroup createViewInstance(@NonNull ThemedReactContext context) {
    return new EffectUIStickyHeader(context);
  }
}
