package dev.podjs.runtime;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.ContentObserver;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.media3.common.C;
import androidx.media3.exoplayer.ExoPlayer;
import dev.podjs.runtime.PodVideoSystemAudio.State;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;
import org.json.JSONException;
import org.json.JSONObject;

/** Main-thread system audio observer. Never owns a user volume or mute setting.
 * The player owner must close this before releasing its output (including background playback).
 */
final class PodMediaAudioPolicy implements AutoCloseable {
    static final String VOLUME_CHANGED = "android.media.VOLUME_CHANGED_ACTION";
    static final String STREAM_MUTE_CHANGED = "android.media.STREAM_MUTE_CHANGED_ACTION";
    // Process lifetime only: shared by foreground, neighbours and replacement players.
    private static boolean crownOverride;
    private static final Map<Context, SystemObserver> observers = new IdentityHashMap<>();
    private final SystemObserver observer;

    private final Context context;
    private final Consumer<Float> output;
    private final ExoPlayer player;
    private Runnable volumeChanged = () -> {};
    private boolean respectSilentMode, prewarming, closed;
    private State last;
    private boolean lastSilenced;
    private float appliedGain = 1f;
    private boolean audioTrackDisabled;

    static void volumeUpdated(Context context, int direction, State state) {
        if (direction > 0 && state.index > 0) crownOverride = true;
        else if (direction < 0 && state.index == 0) crownOverride = false;
        SystemObserver observer = observers.get(context.getApplicationContext());
        if (observer != null) observer.publish(state);
    }

    static boolean zenSilencesMedia(int filter, int categories) {
        return filter == NotificationManager.INTERRUPTION_FILTER_NONE ||
            filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY && (categories & NotificationManager.Policy.PRIORITY_CATEGORY_MEDIA) == 0;
    }

    // AOSP broadcasts and OEM settings notifications can describe the same change.
    // Coalesce pending callbacks, but always read back late events (other apps can
    // change volume between our write and its broadcast).
    private static final class SystemObserver extends BroadcastReceiver {
        private final Context context;
        private final Set<PodMediaAudioPolicy> policies = new HashSet<>();
        private final Handler main = new Handler(Looper.getMainLooper());
        private final Runnable refresh = this::refreshAll;
        private boolean queued;
        private final ContentObserver settings = new ContentObserver(main) {
            @Override public void onChange(boolean selfChange) { schedule(); }
        };

        SystemObserver(Context context) {
            this.context = context;
            IntentFilter filter = new IntentFilter(AudioManager.RINGER_MODE_CHANGED_ACTION);
            filter.addAction(VOLUME_CHANGED);
            filter.addAction("android.media.STREAM_DEVICES_CHANGED_ACTION");
            filter.addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            filter.addAction(NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED);
            filter.addAction(NotificationManager.ACTION_NOTIFICATION_POLICY_CHANGED);
            filter.addAction(NotificationManager.ACTION_CONSOLIDATED_NOTIFICATION_POLICY_CHANGED);
            filter.addAction(STREAM_MUTE_CHANGED);
            if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(this, filter, Context.RECEIVER_EXPORTED);
            else context.registerReceiver(this, filter);
            try {
                context.getContentResolver().registerContentObserver(Settings.System.CONTENT_URI, true, settings);
                context.getContentResolver().registerContentObserver(Settings.Global.CONTENT_URI, true, settings);
            } catch (RuntimeException error) {
                close();
                throw error;
            }
        }

        @Override public void onReceive(Context context, Intent intent) { schedule(); }

        private void schedule() {
            if (!queued && !policies.isEmpty()) queued = main.post(refresh);
        }

        private void refreshAll() {
            queued = false;
            publish(new State(PodVideoSystemAudio.audio(context)));
        }

        void publish(State state) {
            if (queued) {
                main.removeCallbacks(refresh);
                queued = false;
            }
            for (PodMediaAudioPolicy policy : new ArrayList<>(policies)) policy.apply(state);
        }

        void close() {
            main.removeCallbacks(refresh);
            context.unregisterReceiver(this);
            context.getContentResolver().unregisterContentObserver(settings);
        }
    }

    interface MuteObserver {
        void changed(boolean muted, long observedAtUptimeMs);
        default void playerApplied(boolean muted, long observedAtUptimeMs) { }
        default void failed(long observedAtUptimeMs) { }
    }
    private BooleanSupplier playing = () -> false;
    private MuteObserver muteObserver = (muted, at) -> {};

    /** Observations describe system requests only, never actual mixer/PCM output. */
    void observeMuteChanges(BooleanSupplier playing, Supplier<Float> playerVolume, MuteObserver observer) {
        this.playing = playing;
        this.muteObserver = observer;
    }

    PodMediaAudioPolicy(Context context, Consumer<Float> output) {
        this(context, output, null);
    }

    PodMediaAudioPolicy(Context context, ExoPlayer player) {
        this(context, player::setVolume, player);
    }

    private PodMediaAudioPolicy(Context context, Consumer<Float> output, ExoPlayer player) {
        this.context = context.getApplicationContext();
        this.output = output;
        this.player = player;
        if (player == null || player.getVolume() != 1f) output.accept(1f);
        if (player != null) audioTrackDisabled = player.getTrackSelectionParameters().disabledTrackTypes.contains(C.TRACK_TYPE_AUDIO);
        observer = observers.computeIfAbsent(this.context, SystemObserver::new);
        observer.policies.add(this);
    }

    void respectSilentMode(boolean enabled) { respectSilentMode = enabled; refresh(); }
    void observeVolume(Runnable changed) { volumeChanged = changed; refresh(); }

    State currentVolume() { return last; }
    boolean silenced() { return lastSilenced; }

    JSONObject writeVolume(JSONObject state) throws JSONException {
        if (last != null) return last.write(state, lastSilenced);
        State current = new State(PodVideoSystemAudio.audio(context));
        return current.write(state, respectSilentMode && current.silenced(context, crownOverride));
    }

    void setVolume(float requestedVolume, boolean prewarming) {
        // Historical private gain is ignored. The silent policy and lifecycle hold are independent.
        setHeldMuted(prewarming);
    }

    /** Retirement/prewarm hold; never changes the system mute or index. */
    void setHeldMuted(boolean held) {
        if (closed) return;
        prewarming = held;
        // A reused player can carry private gain or track changes from its previous owner.
        if (player != null) {
            appliedGain = player.getVolume();
            audioTrackDisabled = player.getTrackSelectionParameters().disabledTrackTypes.contains(C.TRACK_TYPE_AUDIO);
        }
        refresh();
    }

    void refresh() {
        if (!closed) apply(new State(PodVideoSystemAudio.audio(context)));
    }

    private void apply(State state) {
        if (closed) return;
        boolean silenced = respectSilentMode && state.silenced(context, crownOverride);
        boolean muteChanged = last != null && last.muted != state.muted;
        boolean changed = last == null || muteChanged || last.index != state.index || last.max != state.max
                || lastSilenced != silenced || !last.ringer.equals(state.ringer);
        last = state;
        lastSilenced = silenced;

        float gain = silenced || (player == null && prewarming) ? 0f : 1f;
        if (appliedGain != gain) {
            output.accept(gain);
            appliedGain = gain;
        }
        if (player != null && audioTrackDisabled != prewarming) {
            player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, prewarming).build());
            audioTrackDisabled = prewarming;
        }
        if (muteChanged && !prewarming && playing.getAsBoolean()) {
            try { muteObserver.changed(state.muted, state.observedAt); } catch (RuntimeException ignored) {}
        }
        if (changed) volumeChanged.run();
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        observer.policies.remove(this);
        if (observer.policies.isEmpty()) {
            observers.remove(context);
            observer.close();
        }
    }
}
