package dev.podjs.runtime;

import android.os.Handler;
import android.view.Choreographer;

import java.util.function.BooleanSupplier;
import java.util.function.LongSupplier;

/** During interaction, posts host work after traversal at most once per display
 * frame. An idle mailbox uses the Handler without requesting a display frame. */
final class PodFrameWorkPoster implements HostTurnQueue.Poster {
    private static final long FRAME_FALLBACK_MS = 50;
    private static final long INTERACTIVE_NS = 2_000_000;
    private static final long IDLE_NS = 4_000_000;
    private static final long VSYNC_GUARD_NS = 1_000_000;
    interface Frames {
        void post(Choreographer.FrameCallback callback);
        void remove(Choreographer.FrameCallback callback);
    }

    private final Handler handler;
    private final Frames frames;
    private final BooleanSupplier visible, interactive;
    private final LongSupplier interval, clock;
    private Wake pending;
    private long deadline;

    PodFrameWorkPoster(Handler handler, BooleanSupplier visible, BooleanSupplier interactive,
                       LongSupplier interval) {
        this(handler, visible, interactive, interval, System::nanoTime, new Frames() {
            @Override public void post(Choreographer.FrameCallback callback) {
                Choreographer.getInstance().postFrameCallback(callback);
            }

            @Override public void remove(Choreographer.FrameCallback callback) {
                Choreographer.getInstance().removeFrameCallback(callback);
            }
        });
    }

    PodFrameWorkPoster(Handler handler, BooleanSupplier visible, BooleanSupplier interactive,
                       LongSupplier interval, LongSupplier clock, Frames frames) {
        this.handler = handler;
        this.visible = visible;
        this.interactive = interactive;
        this.interval = interval;
        this.clock = clock;
        this.frames = frames;
    }

    long deadline() { return deadline; }

    int remainingMicros() {
        return (int) Math.max(0, (deadline-clock.getAsLong())/1_000);
    }

    static long sliceDeadline(long now, long vsync, long interval, boolean interactive) {
        long limit = now + (interactive ? INTERACTIVE_NS : IDLE_NS);
        return Math.min(limit, vsync + interval - VSYNC_GUARD_NS);
    }

    @Override public synchronized void post(Runnable task, long delayMs) {
        pending = new Wake(task);
        handler.postDelayed(pending.register, delayMs);
    }

    @Override public synchronized void remove(Runnable task) {
        if (pending == null || pending.task != task) return;
        pending.cancel();
        pending = null;
    }

    private synchronized boolean owns(Wake wake) { return pending == wake; }

    private final class Wake {
        final Runnable task;
        final Runnable register = this::register;
        final Runnable fallback = this::fallback;
        final Runnable run = this::run;
        final Choreographer.FrameCallback frame = this::onFrame;
        long vsync;
        boolean frameReady;

        Wake(Runnable task) { this.task = task; }

        void register() {
            if (!owns(this)) return;
            if (visible.getAsBoolean() && interactive.getAsBoolean()) {
                frames.post(frame);
                handler.postDelayed(fallback, FRAME_FALLBACK_MS);
            } else {
                run();
            }
        }

        void onFrame(long timestamp) {
            if (!owns(this)) return;
            handler.removeCallbacks(fallback);
            vsync = timestamp;
            frameReady = true;
            handler.post(run);
        }

        void fallback() {
            if (!owns(this)) return;
            frames.remove(frame);
            // A visible surface can stop receiving vsync during display
            // transitions. Give any due frame a looper turn before resuming.
            handler.post(run);
        }

        void run() {
            synchronized (PodFrameWorkPoster.this) {
                if (pending != this) return;
                pending = null;
            }
            long now = clock.getAsLong();
            deadline = frameReady
                ? sliceDeadline(now, vsync, interval.getAsLong(), interactive.getAsBoolean())
                : now + (visible.getAsBoolean() && interactive.getAsBoolean() ? INTERACTIVE_NS : IDLE_NS);
            task.run();
        }

        void cancel() {
            handler.removeCallbacks(register);
            handler.removeCallbacks(fallback);
            handler.removeCallbacks(run);
            frames.remove(frame);
        }
    }
}
