package dev.podjs.runtime;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public final class PodDisplayTest {
    @Test public void roundDensityDependsOnPhysicalWidth() {
        assertEquals(1f, PodDisplay.density(true, 240, .75f), 0f);
        assertEquals(1f, PodDisplay.density(true, 250, 3f), 0f);
        assertEquals(2f, PodDisplay.density(true, 251, .75f), 0f);
        assertEquals(2f, PodDisplay.density(true, 466, .75f), 0f);
        assertEquals(2f, PodDisplay.density(true, 530, 2f), 0f);
    }

    @Test public void rectangularDensityTracksAndroid() {
        assertEquals(.75f, PodDisplay.density(false, 466, .75f), 0f);
        assertEquals(3f, PodDisplay.density(false, 1080, 3f), 0f);
        assertEquals(1f, PodDisplay.density(false, 1080, Float.NaN), 0f);
    }
}
