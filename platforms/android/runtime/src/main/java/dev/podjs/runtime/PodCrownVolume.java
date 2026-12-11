package dev.podjs.runtime;

import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.MotionEvent;
import android.view.ViewGroup;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** An opt-in foreground binding. Only Android audio IPC leaves the UI thread. */
final class PodCrownVolume implements AutoCloseable {
    static final class Position {
        // Retain fractional mouse motion (one native wheel unit is 1/48 of a rotary unit).
        private static final double STEP = 45.0;
        double degrees;
        int max;
        private long last = Long.MIN_VALUE;
        private boolean capped;

        void reset(int index, int maximum) {
            degrees = index * STEP;
            max = maximum;
            capped = false;
            last = Long.MIN_VALUE;
        }

        int move(double delta, long time, boolean guard) {
            if (!guard || delta < 0 || time - last > 600) capped = false;
            if (guard && delta > 0 && degrees < Math.round(max * .21) * STEP) capped = true;
            last = time;
            degrees = Math.max(0, Math.min(max * STEP * (capped ? .21 : 1), degrees + delta));
            return index();
        }

        int index() { return (int)Math.round(degrees / STEP); }
    }

    private static final ExecutorService AUDIO = Executors.newSingleThreadExecutor(r -> new Thread(r, "PodCrown"));
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Position position = new Position();
    private final ViewGroup parent;
    private final AudioManager audio;
    private final PodMediaAudioPolicy policy;
    private final PodCrownOverlay overlay = new PodCrownOverlay();
    private final Consumer<Boolean> visibility;
    private final boolean guard, fixed;
    private final Runnable hide = this::hideOverlay;
    final int owner;
    private boolean showing, muted;
    private volatile boolean closed;

    PodCrownVolume(ViewGroup parent, int owner, boolean guard, Consumer<Boolean> visibility) {
        this.parent = parent;
        this.owner = owner;
        this.guard = guard;
        this.visibility = visibility;
        audio = PodVideoSystemAudio.audio(parent.getContext());
        fixed = audio.isVolumeFixed();
        policy = new PodMediaAudioPolicy(parent.getContext(), ignored -> {});
        policy.respectSilentMode(true);
        policy.observeVolume(this::observe);
        observe();
    }

    private void observe() {
        PodVideoSystemAudio.State state = policy.currentVolume();
        if (state == null || pending != null) return;
        muted = policy.silenced();
        if (position.max != state.max || position.index() != state.index) {
            position.reset(state.index, state.max);
            if (showing) overlay.level(state.index, state.max, 0);
        }
    }

    boolean scroll(MotionEvent event, float degrees) {
        if (closed || fixed || position.max <= 0) return false;
        int before = position.index();
        if (Log.isLoggable("PodCrown", Log.DEBUG))
            Log.d("PodCrown", "input event=" + event.getEventTime() + " degrees=" + degrees + " guard=" + guard
                    + " elapsed=" + (SystemClock.uptimeMillis() - event.getEventTime()));
        long time = event.getEventTime();
        int target = position.move(degrees, time, guard);
        if (target != before || (degrees > 0 && muted && target > 0)) {
            muted = target == 0;
            submit(target, degrees > 0 ? 1 : -1, time);
        }
        if (!showing) {
            showing = true;
            overlay.setBounds(0, 0, parent.getWidth(), parent.getHeight());
            parent.getOverlay().add(overlay);
            parent.post(() -> { if (showing && !closed) visibility.accept(true); });
        }
        overlay.level(target, position.max, time);
        main.removeCallbacks(hide);
        main.postDelayed(hide, 900);
        return true;
    }

    // Exactly one writer. Overwrite an unsent target, never enqueue one task per notch.
    private static final class Target {
        final int index, direction;
        final long time;
        Target(int index, int direction, long time) {
            this.index = index;
            this.direction = direction;
            this.time = time;
        }
    }

    private volatile Target pending;
    private boolean running;

    private synchronized void submit(int index, int sign, long time) {
        pending = new Target(index, sign, time);
        if (running) return;
        running = true;
        AUDIO.execute(this::write);
    }

    private void write() {
        // Recheck immediately after each blocking call. In particular, never wait
        // for a main-loop round trip to pick up a reversal during a slow setter.
        while (!closed) {
            Target target = pending;
            PodVideoSystemAudio.State result = null;
            try {
                audio.setStreamVolume(AudioManager.STREAM_MUSIC, target.index, 0);
                if (Log.isLoggable("PodCrown", Log.DEBUG))
                    Log.d("PodCrown", "set index=" + target.index + " event=" + target.time
                            + " elapsed=" + (SystemClock.uptimeMillis()-target.time));
                if (target != pending || closed) continue;
                result = new PodVideoSystemAudio.State(audio);
                if (target == pending && !closed && target.direction > 0 && result.index > 0 && result.muted) {
                    audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0);
                    result = new PodVideoSystemAudio.State(audio);
                }
            } catch (RuntimeException error) {
                Log.w("PodCrown", "Cannot change media volume", error);
            }
            synchronized (this) {
                if (target != pending) continue;
                running = false;
            }
            PodVideoSystemAudio.State state = result;
            main.post(() -> finish(target, state));
            return;
        }
    }

    private void finish(Target target, PodVideoSystemAudio.State state) {
        if (closed || target != pending) return;
        pending = null;
        if (state == null) policy.refresh();
        else {
            PodVideoSystemAudio.State latest = policy.currentVolume();
            PodMediaAudioPolicy.volumeUpdated(parent.getContext(), target.direction,
                    latest != null && latest.sequence > state.sequence ? latest : state);
        }
        observe();
    }

    private void hideOverlay() {
        if (!showing) return;
        parent.getOverlay().remove(overlay);
        showing = false;
        visibility.accept(false);
    }

    @Override public void close() {
        closed = true;
        main.removeCallbacks(hide);
        hideOverlay();
        policy.close();
    }
}
