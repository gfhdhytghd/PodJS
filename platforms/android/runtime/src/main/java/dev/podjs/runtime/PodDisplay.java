package dev.podjs.runtime;

import android.content.res.Resources;

final class PodDisplay {
    private PodDisplay() {}

    static float density(boolean round, int width, float systemDensity) {
        if (round) return width > 250 ? 2f : 1f;
        return Float.isFinite(systemDensity) && systemDensity > 0 ? systemDensity : 1f;
    }

    static float density(Resources resources) {
        android.util.DisplayMetrics metrics = resources.getDisplayMetrics();
        return density(resources.getConfiguration().isScreenRound(), metrics.widthPixels, metrics.density);
    }
}
