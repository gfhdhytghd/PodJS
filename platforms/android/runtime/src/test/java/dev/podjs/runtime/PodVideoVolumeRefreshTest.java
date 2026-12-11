package dev.podjs.runtime;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Looper;
import android.provider.Settings;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.test.core.app.ApplicationProvider;
import java.lang.reflect.Proxy;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.annotation.*;
import org.robolectric.shadows.ShadowAudioManager;

@RunWith(RobolectricTestRunner.class)
@Config(sdk=30, shadows=PodVideoVolumeRefreshTest.CountingAudio.class)
@LooperMode(LooperMode.Mode.PAUSED)
public class PodVideoVolumeRefreshTest {
    @Implements(AudioManager.class)
    public static class CountingAudio extends ShadowAudioManager {
        int indices, maxima, mutes, ringers;
        @Implementation protected int getStreamVolume(int stream) { indices++; return super.getStreamVolume(stream); }
        @Implementation protected int getStreamMaxVolume(int stream) { maxima++; return super.getStreamMaxVolume(stream); }
        @Implementation protected boolean isStreamMute(int stream) { mutes++; return super.isStreamMute(stream); }
        @Implementation protected int getRingerMode() { ringers++; return super.getRingerMode(); }
        void resetCounts() { indices = maxima = mutes = ringers = 0; }
        void assertReads(int indexReads, int maxReads) {
            assertArrayEquals(new int[]{indexReads, maxReads, 1, 1}, new int[]{indices, maxima, mutes, ringers});
        }
    }

    // Count invocations, including calls Media3 itself would silently deduplicate.
    private static class Output implements AutoCloseable {
        final ExoPlayer player;
        final PodMediaAudioPolicy policy;
        int gains, tracks, changes;
        Output(Context context, boolean held) {
            player = new ExoPlayer.Builder(context).build();
            ExoPlayer proxy = (ExoPlayer)Proxy.newProxyInstance(ExoPlayer.class.getClassLoader(),
                    new Class<?>[]{ExoPlayer.class}, (obj, method, args) -> {
                        if (method.getName().equals("setVolume")) gains++;
                        if (method.getName().equals("setTrackSelectionParameters")) tracks++;
                        return method.invoke(player, args);
                    });
            policy = new PodMediaAudioPolicy(context, proxy);
            policy.respectSilentMode(true);
            policy.setHeldMuted(held);
            policy.observeVolume(() -> changes++);
            gains = tracks = changes = 0;
        }
        public void close() { policy.close(); player.release(); }
    }

    @Test public void refreshSkipsUnchangedPlayerWritesAndSeparatesGainFromTrack() {
        Context context = ApplicationProvider.getApplicationContext();
        AudioManager audio = PodVideoSystemAudio.audio(context);
        audio.setStreamVolume(3, 5, 0);
        audio.setRingerMode(AudioManager.RINGER_MODE_NORMAL);
        try (Output active = new Output(context, false)) {
            active.policy.refresh();
            active.policy.setVolume(1f, false);
            assertEquals(0, active.gains);
            assertEquals(0, active.tracks);
            audio.setRingerMode(AudioManager.RINGER_MODE_VIBRATE);
            active.policy.refresh();
            active.policy.refresh();
            assertEquals(1, active.gains);
            assertEquals(0, active.tracks);
            active.policy.setHeldMuted(true);
            active.policy.refresh();
            assertEquals(1, active.gains);
            assertEquals(1, active.tracks);
        }
    }

    @Test public void crownAndObserverBurstsShareOneReadbackPerWaveAcrossPlayers() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        AudioManager audio = PodVideoSystemAudio.audio(context);
        CountingAudio counts = (CountingAudio)Shadows.shadowOf(audio);
        audio.setStreamVolume(3, 5, 0);
        audio.setRingerMode(AudioManager.RINGER_MODE_NORMAL);
        try (Output active = new Output(context, false); Output standby = new Output(context, true)) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            counts.resetCounts();
            PodVideoSystemAudio.update(context, new JSONObject().put("volume", .8).put("crownDirection", 1));
            // Include target calculation and checking the current index before the write.
            counts.assertReads(2, 2);
            for (int index : new int[]{audio.getStreamVolume(3), 2}) {
                audio.setStreamVolume(3, index, 0);
                counts.resetCounts();
                context.sendBroadcast(new Intent(PodMediaAudioPolicy.VOLUME_CHANGED));
                context.getContentResolver().notifyChange(Settings.System.CONTENT_URI, null);
                Shadows.shadowOf(Looper.getMainLooper()).idle();
                counts.assertReads(1, 1);
                for (Output output : new Output[]{active, standby}) {
                    assertEquals(index == 2 ? 2 : 1, output.changes);
                    assertEquals(0, output.gains);
                    assertEquals(0, output.tracks);
                }
            }
        } finally {
            PodVideoSystemAudio.update(context, new JSONObject().put("volume", 0).put("crownDirection", -1));
        }
    }

    @Test public void sequenceIdentifiesTheReadbackNotTheDeliveryTime() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        try (Output active = new Output(context, false); Output standby = new Output(context, true)) {
            PodVideoSystemAudio.update(context, new JSONObject().put("volume", .1));
            long first = active.policy.writeVolume(new JSONObject()).getLong("audioSequence");
            assertEquals(first, standby.policy.writeVolume(new JSONObject()).getLong("audioSequence"));
            assertEquals(first, active.policy.writeVolume(new JSONObject()).getLong("audioSequence"));
            PodVideoSystemAudio.update(context, new JSONObject().put("volume", .2));
            assertTrue(active.policy.writeVolume(new JSONObject()).getLong("audioSequence") > first);
        }
    }
}
