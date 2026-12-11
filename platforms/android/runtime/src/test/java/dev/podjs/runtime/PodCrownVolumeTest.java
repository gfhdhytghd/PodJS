package dev.podjs.runtime;

import static org.junit.Assert.*;
import org.junit.Test;

public class PodCrownVolumeTest {
    @Test public void linearForAllGroupingsSpeedsAndReversals() {
        for (int interval : new int[]{1, 20, 70, 750}) {
            for (int group : new int[]{1, 8, 18, 48, 72, 144, 288}) {
                PodCrownVolume.Position p = new PodCrownVolume.Position();
                p.reset(0, 16);
                long t = 0;
                for (int sign : new int[]{1,-1}) {
                    for (int i = 0; i < 16*144; i += group) {
                        int units = sign > 0 ? i + group : 16*144 - i - group;
                        assertEquals(Math.round(units / 144f), p.move(sign * group * .3125, t += interval, false));
                    }
                }
                assertEquals(0, p.degrees, 0);
            }
        }
    }

    @Test public void guardStopsAtTwentyOnePercentAndRestartsAfterIdle() {
        PodCrownVolume.Position p = new PodCrownVolume.Position();
        p.reset(0, 16);
        assertEquals(3, p.move(450, 0, true));
        assertEquals(3, p.move(45, 600, true));
        assertEquals(4, p.move(45, 1201, true));
        assertEquals(0, p.move(-450, 1202, true));
        assertEquals(1, p.move(45, 1203, true));
    }
}
