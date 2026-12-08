package dev.podjs.runtime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.os.Handler;
import android.os.Looper;
import android.view.Choreographer;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.LooperMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30)
@LooperMode(LooperMode.Mode.PAUSED)
public final class PodFrameWorkPosterTest {
    @Test public void interactiveAndIdleSlicesStopBeforeNextVsync() {
        long frame = 100_000_000L;
        long interval = 16_666_667L;
        assertEquals(frame + 2_000_000L, PodFrameWorkPoster.sliceDeadline(frame, frame, interval, true));
        assertEquals(frame + 4_000_000L, PodFrameWorkPoster.sliceDeadline(frame, frame, interval, false));
        long late = frame + 16_000_000L;
        assertTrue(PodFrameWorkPoster.sliceDeadline(late, frame, interval, true) < late);
        assertTrue(PodFrameWorkPoster.sliceDeadline(late, frame, interval, false) < late);
    }

    private static final class Frames implements PodFrameWorkPoster.Frames {
        private Choreographer.FrameCallback next;

        @Override public void post(Choreographer.FrameCallback callback) {
            assertTrue(next == null);
            next = callback;
        }

        @Override public void remove(Choreographer.FrameCallback callback) {
            if (next == callback) next = null;
        }

        void deliver(long timestamp) {
            Choreographer.FrameCallback callback = next;
            next = null;
            callback.doFrame(timestamp);
        }
    }

    @Test public void lateInteractiveWorkYieldsAndResumesAfterDistinctFrames() {
        Looper looper = Looper.getMainLooper();
        List<String> order = new ArrayList<>();
        AtomicLong now = new AtomicLong();
        Frames frames = new Frames();
        PodFrameWorkPoster poster = new PodFrameWorkPoster(
            new Handler(looper), () -> true, () -> true, () -> 16_666_667L, now::get, frames);
        HostTurnQueue queue = new HostTurnQueue(poster, now::get, poster::deadline);
        queue.post(() -> {
            order.add("work 1");
            queue.post(() -> order.add("work 2"));
        });

        shadowOf(looper).idleFor(Duration.ofMillis(1));
        order.add("late frame");
        now.set(116_000_000L);
        frames.deliver(100_000_000L);
        shadowOf(looper).idle();
        assertEquals(Arrays.asList("late frame"), order);

        shadowOf(looper).idleFor(Duration.ofMillis(1));
        order.add("frame 1");
        now.set(117_000_000L);
        frames.deliver(now.get());
        assertEquals(Arrays.asList("late frame", "frame 1"), order);
        shadowOf(looper).idle();
        assertEquals(Arrays.asList("late frame", "frame 1", "work 1"), order);

        shadowOf(looper).idleFor(Duration.ofMillis(1));
        order.add("frame 2");
        now.set(134_000_000L);
        frames.deliver(now.get());
        shadowOf(looper).idle();
        assertEquals(Arrays.asList("late frame", "frame 1", "work 1", "frame 2", "work 2"), order);
        assertEquals(0, queue.pendingCount());
    }

    @Test public void stalledVsyncHasABoundedFallbackAndDoesNotDeliverTwice() {
        Looper looper = Looper.getMainLooper();
        List<Integer> order = new ArrayList<>();
        Frames frames = new Frames();
        PodFrameWorkPoster poster = new PodFrameWorkPoster(
            new Handler(looper), () -> true, () -> true, () -> 16_666_667L, () -> 0, frames);
        HostTurnQueue queue = new HostTurnQueue(poster, () -> 0, poster::deadline);
        queue.post(() -> order.add(1));
        shadowOf(looper).idleFor(Duration.ofMillis(1));
        Choreographer.FrameCallback stale = frames.next;
        shadowOf(looper).idleFor(Duration.ofMillis(49));
        assertTrue(order.isEmpty());
        shadowOf(looper).idleFor(Duration.ofMillis(1));
        assertEquals(Arrays.asList(1), order);
        assertTrue(frames.next == null);
        stale.doFrame(100_000_000L);
        shadowOf(looper).idle();
        assertEquals(Arrays.asList(1), order);
    }

    @Test public void idleAndBackgroundWorkDoNotRequestDisplayCallbacks() {
        Looper looper = Looper.getMainLooper();
        for (boolean visible : new boolean[] {true, false}) {
            List<Integer> order = new ArrayList<>();
            Frames frames = new Frames();
            PodFrameWorkPoster poster = new PodFrameWorkPoster(
                new Handler(looper), () -> visible, () -> false, () -> 16_666_667L, () -> 0, frames);
            HostTurnQueue queue = new HostTurnQueue(poster, () -> 0, poster::deadline);
            queue.post(() -> {
                order.add(1);
                queue.post(() -> order.add(2));
            });
            shadowOf(looper).idleFor(Duration.ofMillis(1));
            shadowOf(looper).idleFor(Duration.ofMillis(1));
            assertEquals(Arrays.asList(1, 2), order);
            assertTrue(frames.next == null);
        }
    }
}
