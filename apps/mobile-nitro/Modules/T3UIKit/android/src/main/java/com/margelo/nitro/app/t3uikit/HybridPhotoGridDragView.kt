package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridPhotoGridDragView
    private constructor(
        override val nativeState: ViewState,
    ) : HybridPhotoGridDragViewSpec(),
        NativeView,
        ViewOperations by nativeState {
        override var dragEnabled: Boolean = false
        override var columns: Double = 3.0
        override var tileSize: Double = 0.0
        override var gap: Double = 2.0
        override var leadingCount: Double = 0.0
        override var photoCount: Double = 0.0
        override var contentInsetLeft: Double = 0.0
        override var contentInsetTop: Double = 2.0
        override var bottomAutoScrollInset: Double = 16.0

        override fun setOnDragSelect(
            listener: Callback<(phase: String, anchorIndex: Double, currentIndex: Double) -> Unit>?,
        ) = Unit

        init {
            nativeState.bind(this)
        }

        companion object : HybridPhotoGridDragViewSpec.Companion {
            override fun constructor(): HybridPhotoGridDragView {
                val host = NitroViewGroup(AndroidHost.context)
                return HybridPhotoGridDragView(ViewState(host))
            }
        }
    }
