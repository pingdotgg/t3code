package website.effect.ui;

import android.content.Context;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.widget.ScrollView;
import com.facebook.react.views.view.ReactViewGroup;

// Pins itself to the top of its scroll view on the UI thread, as the scroll
// moves and as Fabric lays it or its neighbors out, until the next header
// pushes it away. It keeps Fabric's top in `layoutTop` and offsets its frame
// from there, so the layout and the pin land in the same frame.
public final class EffectUIStickyHeader extends ReactViewGroup {
  // Runs inside the scroll view's onScrollChanged, also for flings and for
  // maintainVisibleContentPosition, before the frame is drawn.
  private static final View.OnScrollChangeListener PIN =
      (scroll, x, y, oldX, oldY) -> {
        View content = ((ViewGroup) scroll).getChildAt(0);
        if (content instanceof ViewGroup) pinAll((ViewGroup) content, null);
      };

  private int layoutTop;

  public EffectUIStickyHeader(Context context) {
    super(context);
  }

  @Override
  protected void onAttachedToWindow() {
    super.onAttachedToWindow();
    ScrollView scroll = scrollOf(getParent());
    if (scroll != null) {
      scroll.setOnScrollChangeListener(PIN);
      pinAll((ViewGroup) getParent(), null);
    }
  }

  @Override
  protected void onDetachedFromWindow() {
    ViewParent parent = getParent();
    super.onDetachedFromWindow();
    ScrollView scroll = scrollOf(parent);
    if (scroll != null && !pinAll((ViewGroup) parent, this)) {
      scroll.setOnScrollChangeListener(null);
    }
  }

  @Override
  protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
    super.onLayout(changed, left, top, right, bottom);
    layoutTop = top;
    if (scrollOf(getParent()) != null) pinAll((ViewGroup) getParent(), null);
  }

  private static ScrollView scrollOf(ViewParent parent) {
    ViewParent scroll = parent == null ? null : parent.getParent();
    return scroll instanceof ScrollView ? (ScrollView) scroll : null;
  }

  // Pins the headers among the content's children, except `gone`, and
  // reports whether there were any.
  private static boolean pinAll(ViewGroup content, View gone) {
    boolean any = false;
    for (int i = 0; i < content.getChildCount(); i++) {
      View child = content.getChildAt(i);
      if (child == gone || !(child instanceof EffectUIStickyHeader)) continue;
      ((EffectUIStickyHeader) child).pin(content, gone);
      any = true;
    }
    return any;
  }

  private void pin(ViewGroup content, View gone) {
    ScrollView scroll = scrollOf(content);
    if (scroll == null) return;
    int height = getHeight();
    int y = Math.max(layoutTop, scroll.getScrollY() - content.getTop());
    for (int i = 0; i < content.getChildCount(); i++) {
      View view = content.getChildAt(i);
      if (view == this || view == gone || !(view instanceof EffectUIStickyHeader)) continue;
      int next = ((EffectUIStickyHeader) view).layoutTop;
      if (next > layoutTop) y = Math.min(y, Math.max(layoutTop, next - height));
    }
    if (y != getTop()) offsetTopAndBottom(y - getTop());
  }
}
