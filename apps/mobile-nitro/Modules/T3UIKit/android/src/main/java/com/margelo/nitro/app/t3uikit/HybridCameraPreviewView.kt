package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.camera.view.PreviewView
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridCameraPreviewView
    private constructor(
        override val nativeState: ViewState,
    ) : HybridCameraPreviewViewSpec(),
        NativeView,
        ViewOperations by nativeState {
        init {
            nativeState.bind(this)
        }

        companion object : HybridCameraPreviewViewSpec.Companion {
            override fun constructor(): HybridCameraPreviewView {
                val host = NitroCameraPreviewHostView(AndroidHost.context)
                return HybridCameraPreviewView(ViewState(host))
            }
        }
    }

private class NitroCameraPreviewHostView(
    context: Context,
) : FrameLayout(context) {
    private val preview =
        PreviewView(context).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            scaleType = PreviewView.ScaleType.FILL_CENTER
            layoutParams = LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        }

    // PreviewView adds its TextureView dynamically when the surface arrives; re-measure inside Yoga.
    private val relayoutRunnable =
        Runnable {
            if (isAttachedToWindow) relayoutPreview()
        }

    init {
        setBackgroundColor(Color.BLACK)
        preview.setOnHierarchyChangeListener(
            object : OnHierarchyChangeListener {
                override fun onChildViewAdded(
                    parent: View?,
                    child: View?,
                ) {
                    relayoutPreview()
                }

                override fun onChildViewRemoved(
                    parent: View?,
                    child: View?,
                ) = Unit
            },
        )
        addView(preview)
    }

    private fun relayoutPreview() {
        val w = width.takeIf { it > 0 } ?: measuredWidth
        val h = height.takeIf { it > 0 } ?: measuredHeight
        if (w <= 0 || h <= 0) return
        preview.measure(
            MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY),
        )
        preview.layout(0, 0, w, h)
        preview.invalidate()
    }

    override fun requestLayout() {
        super.requestLayout()
        removeCallbacks(relayoutRunnable)
        post(relayoutRunnable)
    }

    override fun onLayout(
        changed: Boolean,
        left: Int,
        top: Int,
        right: Int,
        bottom: Int,
    ) {
        super.onLayout(changed, left, top, right, bottom)
        if (right - left > 0 && bottom - top > 0) relayoutPreview()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        relayoutPreview()
        T3NitroAttachmentCamera.attach(preview)
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(relayoutRunnable)
        T3NitroAttachmentCamera.detach(preview)
        super.onDetachedFromWindow()
    }
}
