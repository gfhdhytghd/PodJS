package dev.podjs.runtime;

import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

/**
 * A retained guest keeps its boot-time logical extent when nativeResize replaces
 * the renderer window. Apply that same window mapping to all video siblings as
 * a unit, including already decoded standbys, pager offsets and outline clips.
 * Keep the preview in the window overlay so it can still cover guest controls.
 */
final class PodVideoViewport extends FrameLayout {
    private final ViewGroup host;
    private final View guest;
    private final PodMediaStartupPreview preview;
    private final Runnable onScaled;
    private final OnLayoutChangeListener resize = (v,l,t,r,b,ol,ot,or,ob) -> resize(r-l,b-t);
    private int baseWidth, baseHeight;

    PodVideoViewport(ViewGroup host, View guest, PodMediaStartupPreview preview, Runnable onScaled) {
        super(host.getContext());
        this.host = host;
        this.guest = guest;
        this.preview = preview;
        this.onScaled = onScaled;
        setPivotX(0);
        setPivotY(0);
        setLayoutParams(new LayoutParams(1, 1));
    }

    void install() {
        int index = host.indexOfChild(guest);
        host.addView(this, index < 0 ? 0 : index);
        guest.addOnLayoutChangeListener(resize);
        resize(guest.getWidth(), guest.getHeight());
    }

    void dispose() {
        guest.removeOnLayoutChangeListener(resize);
        host.removeView(this);
    }

    PodRuntimeView runtime() {
        return guest instanceof PodRuntimeView ? (PodRuntimeView)guest : null;
    }

    // Mirror logical_extent in podjs-runtime, then the video services' dp rounding.
    private static int extent(int physical, float density, boolean round) {
        double units = physical / (double)density;
        int logical = Math.max(1, (int)(round ? Math.ceil(units) : Math.round(units)));
        return Math.max(1, Math.round(logical * density));
    }

    void boot(int width, int height, float density, boolean round) {
        baseWidth = extent(width, density, round);
        baseHeight = extent(height, density, round);
        setLayoutParams(new LayoutParams(baseWidth, baseHeight));
        resize(width, height);
    }

    void resize(int width, int height) {
        if (baseWidth == 0 || baseHeight == 0 || width <= 0 || height <= 0) return;
        boolean wasIdentity = getScaleX() == 1 && getScaleY() == 1;
        setScaleX(width / (float)baseWidth);
        setScaleY(height / (float)baseHeight);
        preview.setViewportScale(getScaleX(), getScaleY());
        if (wasIdentity && (getScaleX() != 1 || getScaleY() != 1)) onScaled.run();
    }
}
