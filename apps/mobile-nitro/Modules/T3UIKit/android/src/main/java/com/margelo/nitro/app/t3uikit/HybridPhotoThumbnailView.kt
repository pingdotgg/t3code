package com.margelo.nitro.app.t3uikit

import android.widget.FrameLayout
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridPhotoThumbnailView
    private constructor(
        override val nativeState: ViewState,
    ) : HybridPhotoThumbnailViewSpec(),
        NativeView,
        ViewOperations by nativeState {
        override var photoId: String = ""

        init {
            nativeState.bind(this)
        }

        companion object : HybridPhotoThumbnailViewSpec.Companion {
            override fun constructor(): HybridPhotoThumbnailView {
                val host = FrameLayout(AndroidHost.context)
                return HybridPhotoThumbnailView(ViewState(host))
            }
        }
    }
