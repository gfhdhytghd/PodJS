package dev.podjs.runtime;

import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioManager;
import android.os.SystemClock;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONException;
import org.json.JSONObject;

/** STREAM_MUSIC on its currently routed output. No persisted or player-local volume. */
final class PodVideoSystemAudio {
    static AudioManager audio(Context context) { return (AudioManager)context.getSystemService(Context.AUDIO_SERVICE); }
    /** One routed readback per main-thread wave, including at most one zen lookup. */
    static final class State {
        // A service result can overtake a frame event. Stamp each actual read,
        // including distinct observations within the same uptime millisecond.
        private static final AtomicLong nextSequence = new AtomicLong();
        final long sequence = nextSequence.incrementAndGet();
        final long observedAt = SystemClock.uptimeMillis();
        final int index, max;
        final boolean muted;
        final String ringer;
        private Boolean zenSilent;

        State(AudioManager audio) {
            index = audio.getStreamVolume(AudioManager.STREAM_MUSIC);
            max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            muted = audio.isStreamMute(AudioManager.STREAM_MUSIC) || index == 0;
            int mode = audio.getRingerMode();
            ringer = mode == 0 ? "silent" : mode == 1 ? "vibrate" : mode == 2 ? "normal" : "unknown";
        }

        boolean silenced(Context context, boolean crownOverride) {
            if (muted) return true;
            if (crownOverride) return false;
            if (!ringer.equals("normal")) return true;
            if (zenSilent == null) {
                NotificationManager notifications = context.getSystemService(NotificationManager.class);
                int filter = notifications == null ? NotificationManager.INTERRUPTION_FILTER_ALL
                        : notifications.getCurrentInterruptionFilter();
                NotificationManager.Policy policy = filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY
                        ? notifications.getConsolidatedNotificationPolicy() : null;
                zenSilent = PodMediaAudioPolicy.zenSilencesMedia(filter, policy == null ? 0 : policy.priorityCategories);
            }
            return zenSilent;
        }

        JSONObject write(JSONObject state, boolean silenced) throws JSONException {
            return state.put("audioSequence", sequence).put("ringerMode", ringer).put("silenced", silenced)
                    .put("volume", index / (double)Math.max(1, max)).put("volumeIndex", index)
                    .put("volumeMax", max).put("muted", muted);
        }
    }

    static JSONObject snapshot(Context context, PodMediaAudioPolicy policy, JSONObject state) throws Exception {
        if (policy == null) return snapshot(context, state);
        return policy.writeVolume(state);
    }
    static JSONObject snapshot(Context context, JSONObject state) throws Exception {
        return new State(audio(context)).write(state, state.optBoolean("silenced", false));
    }
    static void update(Context context, JSONObject args) throws Exception {
        AudioManager audio=audio(context);
        int crown=args.optInt("crownDirection",0);
        if(args.has("crownDirection") && (!(args.get("crownDirection") instanceof Number) || (args.getDouble("crownDirection")!=1 && args.getDouble("crownDirection")!=-1)))throw new IllegalArgumentException("invalid_crown_direction");
        if(args.has("muted")) {
            if(!(args.get("muted") instanceof Boolean)||args.has("volume"))throw new IllegalArgumentException("invalid_volume");
            boolean muted=args.getBoolean("muted");
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC,muted?AudioManager.ADJUST_MUTE:AudioManager.ADJUST_UNMUTE,0);
            // Let Android restore its own audible index first. Clearing the
            // flag at a true zero index remains silent: explicit unmute then
            // requests the lowest audible system step, never a private gain.
            if(!muted&&audio.getStreamVolume(AudioManager.STREAM_MUSIC)==0&&!audio.isVolumeFixed())
                audio.setStreamVolume(AudioManager.STREAM_MUSIC,Math.min(audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC),Math.max(1,audio.getStreamMinVolume(AudioManager.STREAM_MUSIC))),0);
        } else {
            double value=args.optDouble("volume",-1);
            if(!Double.isFinite(value)||value<0||value>1)throw new IllegalArgumentException("invalid_volume");
            int target=Math.round(audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)*(float)value);
            if(!audio.isVolumeFixed()&&target!=audio.getStreamVolume(AudioManager.STREAM_MUSIC))audio.setStreamVolume(AudioManager.STREAM_MUSIC,target,0);
        }
        // Explicit user volume-up also unmutes at a capped/unchanged index.
        // Automatic ringer/zen observations never reach this write path.
        State state = new State(audio);
        if (crown > 0 && state.index > 0 && state.muted) {
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0);
            state = new State(audio);
        }
        PodMediaAudioPolicy.volumeUpdated(context, crown, state);
    }
}
