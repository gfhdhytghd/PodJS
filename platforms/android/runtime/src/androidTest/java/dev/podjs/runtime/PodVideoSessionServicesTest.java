package dev.podjs.runtime;

import static org.junit.Assert.*;

import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.view.TextureView;
import android.view.View;

import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Device coverage for probed decoder capacity and retained-surface handoff. */
public final class PodVideoSessionServicesTest {
    @Test public void transitionOffsetsFollowTheFingerInBothDirections() {
        assertArrayEquals(new float[]{-60f, 180f}, PodVideoSessionServices.transitionOffsets(240, .25f, "up"), .001f);
        assertArrayEquals(new float[]{60f, -180f}, PodVideoSessionServices.transitionOffsets(240, .25f, "down"), .001f);
        assertArrayEquals(new float[]{-240f, 0f}, PodVideoSessionServices.transitionOffsets(240, 2f, "up"), .001f);
    }

    @Test public void closingActiveSessionOffMainDoesNotPollThePlayer() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context target = instrumentation.getTargetContext();
        File fixture = copyFixture(instrumentation.getContext(), target, "close-active.mp4");
        VideoTestActivity activity = (VideoTestActivity) instrumentation.startActivitySync(
                new Intent(instrumentation.getContext(), VideoTestActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        int codecs = PodVideoCodecGate.PROCESS.live();
        PodVideoDecoderBudget budget = new PodVideoDecoderBudget(2);
        try (PodMediaPrefixCache prefix = new PodMediaPrefixCache(new File(target.getCacheDir(), "close-active-prefix"))) {
            PodVideoSessionServices services = new PodVideoSessionServices(target, budget, prefix);
            try {
                instrumentation.runOnMainSync(() -> services.attachToParent(activity.videoHost()));
                JSONObject bounds = new JSONObject().put("x", 0).put("y", 0).put("width", 80).put("height", 80);
                Result prepared = call(services, "video.session.prepare", new JSONObject()
                        .put("sessionId", "front").put("url", fixture.getName()).put("bounds", bounds)
                        .put("autoplay", true).put("muted", true).put("loop", true));
                ok(prepared);
                await("foreground frame", 5000, () -> call(services, "video.session.state",
                        new JSONObject().put("sessionId", "front")).value.getBoolean("hasRenderedFirstFrame"));
            } finally {
                // Leave the decoder live. This call runs on the instrumentation thread.
                services.close();
            }
            await("decoder and codec release", 3000, () -> budget.inUse() == 0 && PodVideoCodecGate.PROCESS.live() == codecs);
            await("surface removal", 3000, () -> activity.videoHost().getChildCount() == 0);
        } finally {
            instrumentation.runOnMainSync(activity::finish);
            instrumentation.waitForIdleSync();
            assertTrue(fixture.delete() || !fixture.exists());
        }
    }

    @Test public void presentHiddenPlayerChecksGenerationAndAppliesPlaybackOnce() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context target = instrumentation.getTargetContext();
        File fixture = copyFixture(instrumentation.getContext(), target, "hidden-session.mp4");
        VideoTestActivity activity = (VideoTestActivity) instrumentation.startActivitySync(
                new Intent(instrumentation.getContext(), VideoTestActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        int codecs = PodVideoCodecGate.PROCESS.live();
        PodVideoDecoderBudget budget = new PodVideoDecoderBudget(2);
        PodVideoSessionServices services = new PodVideoSessionServices(target, budget);
        try {
            instrumentation.runOnMainSync(() -> services.attachToParent(activity.videoHost()));
            for (boolean autoplay : new boolean[]{false, true}) {
                JSONObject bounds = new JSONObject().put("x", 0).put("y", 0).put("width", 80).put("height", 80);
                Result hidden = call(services, "video.session.prepare", new JSONObject()
                        .put("sessionId", "initial").put("url", fixture.getName()).put("bounds", bounds.put("visible",false))
                        .put("transform", new JSONObject().put("scaleMode","standard"))
                        .put("autoplay", false).put("loop", false));
                ok(hidden);
                assertFalse(hidden.value.getBoolean("presented"));
                assertTrue(hidden.value.optBoolean("canPresentInitial"));
                assertTrue(hidden.value.optBoolean("transformApplied"));
                TextureView texture = textures(activity).get(0);
                long generation = hidden.value.getLong("sourceGeneration");
                JSONObject presentation = new JSONObject().put("sourceGeneration", generation + 1)
                        .put("loop", true).put("autoplay", autoplay).put("backgroundPlayback", false)
                        .put("transform",new JSONObject().put("rotationDeg",90).put("scaleMode","standard"));
                JSONObject request = new JSONObject().put("sessionId", "initial").put("bounds", bounds.put("visible",true))
                        .put("initialPresentation",presentation);
                assertNotNull(call(services, "video.session.setBounds", request).error);
                Result stillHidden = call(services, "video.session.state", new JSONObject().put("sessionId","initial"));
                ok(stillHidden);
                assertFalse(stillHidden.value.getBoolean("presented"));
                assertFalse(stillHidden.value.getBoolean("loop"));
                presentation.put("sourceGeneration", generation);
                Result visible = call(services, "video.session.setBounds", request);
                ok(visible);
                assertEquals(generation, visible.value.getLong("sourceGeneration"));
                assertTrue(visible.value.getBoolean("presented"));
                assertTrue(visible.value.getBoolean("loop"));
                assertEquals(autoplay, visible.value.getBoolean("playWhenReady"));
                assertSame(texture, textures(activity).get(0));
                assertNotNull(call(services, "video.session.setBounds", request).error);
                ok(call(services,"video.session.release",new JSONObject().put("sessionId","initial")));
                await("decoder and codec release", 3000, () -> budget.inUse() == 0 && PodVideoCodecGate.PROCESS.live() == codecs);
            }
        } finally {
            services.close();
            await("surface removal", 3000, () -> activity.videoHost().getChildCount() == 0);
            instrumentation.runOnMainSync(activity::finish);
            instrumentation.waitForIdleSync();
            assertTrue(fixture.delete() || !fixture.exists());
        }
    }

    @Test public void twoSessionsPrewarmTransitionPromoteAndReleaseWithoutReplacingSurface() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context target = instrumentation.getTargetContext();
        File fixture = copyFixture(instrumentation.getContext(), target, "session-tiny.mp4");
        // Distinct bindings force an actual decode, even after a cached first frame.
        File nextFixture = copyFixture(instrumentation.getContext(), target, "session-next.mp4");
        File thirdFixture = copyFixture(instrumentation.getContext(), target, "session-third.mp4");
        VideoTestActivity activity = (VideoTestActivity) instrumentation.startActivitySync(
                new Intent(instrumentation.getContext(), VideoTestActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        int codecs = PodVideoCodecGate.PROCESS.live();
        PodVideoDecoderBudget budget = new PodVideoDecoderBudget(2);
        PodVideoSessionServices services = new PodVideoSessionServices(target, budget);
        JSONObject bounds = new JSONObject().put("x", 0).put("y", 0).put("width", 80).put("height", 80)
                .put("roundClip", new JSONObject().put("cx", 40).put("cy", 40).put("radius", 40));
        try {
            instrumentation.runOnMainSync(() -> services.attachToParent(activity.videoHost()));
            Result current = call(services, "video.session.prepare", new JSONObject()
                    .put("sessionId", "current").put("url", fixture.getName()).put("bounds", bounds)
                    .put("autoplay", false).put("muted", true).put("loop", true));
            ok(current); assertEquals("current", current.value.getString("sessionId"));
            TextureView currentTexture = textures(activity).get(0);
            Result capability = call(services, "video.session.capabilities", new JSONObject());
            ok(capability);
            int decoderLimit = capability.value.getInt("decoderLimit");
            assertTrue(decoderLimit >= 1 && decoderLimit <= 2);
            assertEquals("video/mp4v-es", capability.value.getString("decoderMime"));
            assertEquals(PodVideoSessionServices.PREWARM_MAX_LIFETIME_MS, capability.value.getLong("prewarmTimeoutMs"));
            assertEquals(PodVideoSessionServices.PREWARM_TIMEOUT_MS, capability.value.getLong("prewarmIdleTimeoutMs"));
            long prewarmStarted = System.nanoTime();
            Result next = call(services, "video.session.prepare", new JSONObject()
                    .put("sessionId", "next").put("url", nextFixture.getName()).put("bounds", bounds)
                    .put("prewarm", true).put("autoplay", false).put("muted", false).put("loop", true));
            long prewarmElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - prewarmStarted);
            if (decoderLimit < 2) {
                assertEquals("decoder_admission_deferred", next.error);
                assertEquals("Video prewarm admission deferred", next.message);
                assertTrue("single-decoder rejection must be fast: " + prewarmElapsedMs, prewarmElapsedMs < 1_000);
                assertEquals(1, budget.inUse());
                assertEquals(1, textures(activity).size());
                ok(call(services, "video.session.release", new JSONObject().put("sessionId", "current")));
                await("decoder and codec release", 3000, () -> budget.inUse() == 0 && PodVideoCodecGate.PROCESS.live() == codecs);
                return;
            }
            if (next.error != null) {
                assertTrue("runtime prewarm failure must downgrade the lying decoder: " + next.error,
                        next.error.equals("timeout") || next.error.equals("prepare_failed"));
                assertTrue("runtime downgrade must finish below the old 10 second timeout: " + prewarmElapsedMs,
                        prewarmElapsedMs < 5_000);
                Result downgraded = call(services, "video.session.capabilities", new JSONObject()
                        .put("videoMime", capability.value.getString("decoderMime"))
                        .put("videoWidth", capability.value.getInt("decoderWidth"))
                        .put("videoHeight", capability.value.getInt("decoderHeight")));
                ok(downgraded);
                assertEquals(1, downgraded.value.getInt("decoderLimit"));
                assertTrue(downgraded.value.getBoolean("decoderRuntimeDowngraded"));
                assertEquals(1, budget.inUse());
                assertEquals(1, textures(activity).size());

                long rejectedStarted = System.nanoTime();
                Result rejected = call(services, "video.session.prepare", new JSONObject()
                        .put("sessionId", "retry").put("url", fixture.getName()).put("bounds", bounds)
                        .put("prewarm", true));
                long rejectedElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - rejectedStarted);
                assertEquals("decoder_admission_deferred", rejected.error);
                assertEquals("Video prewarm admission deferred", rejected.message);
                assertTrue("cached runtime downgrade must reject immediately: " + rejectedElapsedMs,
                        rejectedElapsedMs < 1_000);
                assertEquals(1, textures(activity).size());
                ok(call(services, "video.session.release", new JSONObject().put("sessionId", "current")));
                await("decoder and codec release", 3000, () -> budget.inUse() == 0 && PodVideoCodecGate.PROCESS.live() == codecs);
                return;
            }
            ok(next); assertEquals("prewarmed", next.value.getString("state"));
            assertTrue("prewarm must resolve below the old 10 second harness timeout: " + prewarmElapsedMs,
                    prewarmElapsedMs < 5_000);
            assertTrue(next.value.getBoolean("hasRenderedFirstFrame"));
            // Prewarm is a track hold; the mute field always describes STREAM_MUSIC.
            assertEquals(current.value.getBoolean("muted"),next.value.getBoolean("muted"));
            assertEquals(1d,next.value.getDouble("appliedVolume"),0d);
            assertFalse(next.value.getBoolean("audioTrackSelected"));
            assertEquals(2, budget.inUse());

            List<TextureView> textures = textures(activity);
            assertEquals(2, textures.size());
            // Standbys latch at full alpha below the opaque foreground. Surface
            // identity must survive the z-order changes during drag and promotion.
            TextureView nextTexture = textures.get(0);
            assertSame(currentTexture, textures.get(1));
            assertEquals(1f, currentTexture.getAlpha(), .001f);
            assertEquals(1f, nextTexture.getAlpha(), .001f);
            assertFalse(nextTexture.getKeepScreenOn());

            Result transition = call(services, "video.session.transition", new JSONObject()
                    .put("fromSessionId", "current").put("toSessionId", "next")
                    .put("progress", .25).put("direction", "up").put("bounds", bounds));
            ok(transition); assertTrue(transition.value.getBoolean("composited"));
            float heightPx = Math.round(80 * PodDisplay.density(target.getResources()));
            assertEquals(-heightPx * .25f, currentTexture.getTranslationY(), 1f);
            assertEquals(heightPx * .75f, nextTexture.getTranslationY(), 1f);

            TextureView retainedNext = nextTexture;
            Result promoted = call(services, "video.session.promote", new JSONObject()
                    .put("sessionId", "next").put("replaceSessionId", "current")
                    .put("transform",new JSONObject().put("scaleMode","standard").put("rotationDeg",0))
                    .put("bounds", bounds).put("autoplay", false));
            ok(promoted); assertEquals("paused", promoted.value.getString("state"));
            assertTrue(promoted.value.getBoolean("presented"));
            assertTrue(promoted.value.optBoolean("transformApplied"));
            assertSame(retainedNext, textures(activity).get(1));
            assertEquals(1f, retainedNext.getAlpha(), .001f);
            assertSame(currentTexture, textures(activity).get(0));
            assertEquals(1f, currentTexture.getAlpha(), .001f);
            assertFalse(currentTexture.getKeepScreenOn());

            // A third slot borrows the retired decoder. A fourth hits the
            // session cap. Neither request may reclaim the promoted surface.
            Result third = call(services, "video.session.prepare", new JSONObject()
                    .put("sessionId", "third").put("url", thirdFixture.getName()).put("bounds", bounds).put("prewarm", true));
            ok(third);
            assertTrue(third.value.getBoolean("hasRenderedFirstFrame"));
            assertEquals(2, budget.inUse());
            Result limit = call(services, "video.session.prepare", new JSONObject()
                    .put("sessionId", "fourth").put("url", fixture.getName()).put("bounds", bounds).put("prewarm", true));
            assertEquals("resource_exhausted", limit.error);
            assertEquals("video_session_limit", limit.message);
            assertTrue(textures(activity).contains(retainedNext));
            ok(call(services, "video.session.release", new JSONObject().put("sessionId", "third")));

            ok(call(services, "video.session.release", new JSONObject().put("sessionId", "current")));
            ok(call(services, "video.session.release", new JSONObject().put("sessionId", "next")));
            await("decoder and codec release", 3000, () -> budget.inUse() == 0 && PodVideoCodecGate.PROCESS.live() == codecs);
        } finally {
            services.close();
            await("surface removal", 3000, () -> activity.videoHost().getChildCount() == 0);
            instrumentation.runOnMainSync(activity::finish);
            instrumentation.waitForIdleSync();
            assertTrue(fixture.delete() || !fixture.exists());
            assertTrue(nextFixture.delete() || !nextFixture.exists());
            assertTrue(thirdFixture.delete() || !thirdFixture.exists());
        }
    }

    private static List<TextureView> textures(VideoTestActivity activity) {
        ArrayList<TextureView> result = new ArrayList<>();
        for (int index = 0; index < activity.videoHost().getChildCount(); index++) {
            View child = activity.videoHost().getChildAt(index);
            if (child instanceof TextureView) result.add((TextureView) child);
        }
        return result;
    }

    private static File copyFixture(Context test, Context target, String name) throws Exception {
        File root = new File(target.getFilesDir(), "podjs/files"); assertTrue(root.exists() || root.mkdirs());
        File output = new File(root, name);
        try (InputStream input = test.getAssets().open("tiny.mp4"); FileOutputStream stream = new FileOutputStream(output)) {
            byte[] buffer = new byte[4096]; for (int count; (count = input.read(buffer)) != -1;) stream.write(buffer, 0, count);
        }
        return output;
    }

    private static Result call(PodVideoSessionServices services, String method, JSONObject args) throws Exception {
        Result result = new Result(); CountDownLatch done = new CountDownLatch(1);
        services.dispatch(method, args, new PodVideoSessionServices.Callback() {
            @Override public void complete(JSONObject value) { result.value = value; result.calls += 1; done.countDown(); }
            @Override public void fail(String code, String message) { result.error = code; result.message = message; result.calls += 1; done.countDown(); }
        });
        assertTrue(method + " timeout", done.await(10, TimeUnit.SECONDS));
        assertEquals(method + " callback count", 1, result.calls);
        return result;
    }

    private static void ok(Result result) throws Exception {
        assertNull(result.message, result.error); assertNotNull(result.value);
        if (result.value.has("ok")) assertTrue(result.value.getBoolean("ok"));
    }

    private static void await(String label, long timeoutMs, Condition condition) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        while (System.nanoTime() < deadline) { if (condition.get()) return; Thread.sleep(25); }
        fail(label + " timed out");
    }

    private interface Condition { boolean get() throws Exception; }
    private static final class Result { JSONObject value; String error, message; int calls; }
}
