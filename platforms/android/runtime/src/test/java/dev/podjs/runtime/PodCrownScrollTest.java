package dev.podjs.runtime;

import static org.junit.Assert.*;
import org.junit.Test;

public class PodCrownScrollTest {
    @Test public void oneWakeForABurstAndNoTail() {
        PodCrownScroll input = new PodCrownScroll();
        for (int i = 0; i < 240; ++i) assertEquals(i == 0, input.add(7.5f));
        for (int i = 0; i < 80; ++i) assertFalse(input.add(-7.5f));
        assertEquals(1200000, input.take());
        assertEquals(0, input.take());
        assertTrue(input.add(-15));
        assertEquals(-15000, input.take());
    }

    @Test public void fractionalDistanceSurvivesFramesAndReversals() {
        for (int batch : new int[]{1, 2, 8, 128}) {
            PodCrownScroll input = new PodCrownScroll();
            int distance = 0;
            for (int i = 1; i <= 8192; ++i) {
                input.add((i <= 6144 ? 1 : -1) / 4096f);
                if (i % batch == 0) distance += input.take();
            }
            assertEquals(1000, distance);
            assertEquals(0, input.take());
        }
    }

    @Test public void inputOwnershipAndLifecycle() {
        PodCrownScroll input = new PodCrownScroll();
        assertFalse(input.axisOnly());
        input.setAxisOnly(true);
        input.add(15);
        input.setAxisOnly(false);
        assertEquals(15000, input.take());
        input.setAxisOnly(true);
        input.add(0.0008f);
        input.clear();
        assertTrue(input.axisOnly());
        assertFalse(input.add(0.0008f));
        assertFalse(input.add(Float.NaN));
        assertFalse(input.add(Float.POSITIVE_INFINITY));
        assertEquals(0, input.take());
        input.add(-15);
        input.reset();
        assertFalse(input.axisOnly());
        assertEquals(0, input.take());
    }
}
