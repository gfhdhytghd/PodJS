package dev.podjs.runtime;

import android.content.Context;
import android.os.Looper;
import android.view.View;
import android.view.MotionEvent;
import android.widget.ImageView;
import java.util.Map;
import java.lang.reflect.Constructor;
import android.widget.FrameLayout;
import androidx.test.core.app.ApplicationProvider;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

@RunWith(RobolectricTestRunner.class) @Config(sdk=30)
public class PodVideoViewportTest {
    private static Object field(Object owner, String name) throws Exception {
        Field f = owner.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.get(owner);
    }

    private static void layout(View view, int w, int h) {
        view.measure(View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY),
                     View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY));
        view.layout(0, 0, w, h);
    }

    @Test public void retainedTextureFollowsHostWithoutAnotherGuestCommand() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        FrameLayout root = new FrameLayout(context);
        View controls = new View(context);
        root.addView(controls, new FrameLayout.LayoutParams(-1, -1));
        layout(root, 384, 384);
        try (PodServices services = new PodServices(context, line -> {})) {
            services.attachVideo(root, controls);
            services.setViewportDensity(PodDisplay.density(true, 384, 1.5f), 384, 384, true);
            shadowOf(Looper.getMainLooper()).idle();
            Object video = field(services, "video");
            Method apply = PodVideoServices.class.getDeclaredMethod("applyBounds", JSONObject.class);
            apply.setAccessible(true);
            apply.invoke(video, new JSONObject("{width:192,height:192,roundClip:{cx:96,cy:96,radius:96}}"));
            View texture = (View)field(video, "videoView");
            assertTrue(texture.getClipToOutline());
            assertSame(controls, root.getChildAt(1));
            assertSame(texture.getParent(), root.getChildAt(0));
            assertEquals(0f, root.getChildAt(0).getPivotX(), 0);
            assertEquals(0f, root.getChildAt(0).getPivotY(), 0);
            for (int[] size : new int[][]{{384,384},{466,466},{454,502},{320,320},{384,384}}) {
                layout(root, size[0], size[1]);
                View parent = (View)texture.getParent();
                assertEquals(size[0] == 384, PodVideoDirectOutput.supportsViewport(texture));
                assertEquals(size[0], texture.getWidth() * parent.getScaleX(), .001f);
                assertEquals(size[1], texture.getHeight() * parent.getScaleY(), .001f);
            }
        }
    }

    @Test public void retainedSessionsClipAndDragInTheSameSpaceAsPreview() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        FrameLayout root = new FrameLayout(context);
        View controls = new View(context);
        root.addView(controls, new FrameLayout.LayoutParams(-1, -1));
        layout(root, 320, 320);
        try (PodServices services = new PodServices(context, line -> {})) {
            services.attachVideo(root, controls);
            services.setViewportDensity(2, 320, 320, true);
            shadowOf(Looper.getMainLooper()).idle();
            PodVideoSessionServices service = (PodVideoSessionServices)field(services, "videoSessions");
            Class<?> session = Class.forName("dev.podjs.runtime.PodVideoSessionServices$Session");
            Constructor<?> create = session.getDeclaredConstructor(PodVideoSessionServices.class,
                    String.class, boolean.class, boolean.class);
            create.setAccessible(true);
            Class<?> bounds = Class.forName("dev.podjs.runtime.PodVideoSessionServices$Bounds");
            Method read = bounds.getDeclaredMethod("read", JSONObject.class, float.class, boolean.class);
            read.setAccessible(true);
            Method apply = session.getDeclaredMethod("applyBounds", bounds);
            apply.setAccessible(true);
            @SuppressWarnings("unchecked")
            Map<String,Object> sessions = (Map<String,Object>)field(service, "sessions");
            for (String id : new String[]{"active", "prewarm"}) {
                Object slot = create.newInstance(service, id, id.equals("prewarm"), false);
                sessions.put(id, slot);
                JSONObject rect = new JSONObject("{width:160,height:160,roundClip:{cx:80,cy:80,radius:80},translateY:10,pagerOffset:{x:0,y:10}}");
                Object value = read.invoke(null, rect, 2f, true);
                Field target = session.getDeclaredField("bounds");
                target.setAccessible(true);
                target.set(slot, value);
                apply.invoke(slot, value);
            }
            PodMediaStartupPreview preview = (PodMediaStartupPreview)field(root.getChildAt(0), "preview");
            assertSame(root, preview.parent);
            preview.image = new ImageView(context);
            preview.image.layout(20, 10, 300, 310);
            layout(root, 454, 400);
            assertEquals(-20, preview.image.getPivotX(), 0);
            assertEquals(-10, preview.image.getPivotY(), 0);
            assertEquals(454f/320, preview.image.getScaleX(), 0);
            assertEquals(400f/320, preview.image.getScaleY(), 0);
            for (Object slot : sessions.values()) {
                View texture = (View)field(slot, "videoView");
                assertSame(root.getChildAt(0), texture.getParent());
                assertTrue(texture.getClipToOutline());
                assertEquals(0, (int)field(slot, "clipTop") + texture.getTranslationY(), 0);
                assertEquals(400, ((int)field(slot, "clipBottom") + texture.getTranslationY())
                        * root.getChildAt(0).getScaleY(), .001f);
            }
            PodVideoDragInput input = (PodVideoDragInput)field(service, "dragInput");
            MotionEvent down = MotionEvent.obtain(0, 0, MotionEvent.ACTION_DOWN, 227, 200, 0);
            MotionEvent move = MotionEvent.obtain(0, 1, MotionEvent.ACTION_MOVE, 113.5f, 100, 0);
            service.pagerInput(down);
            assertTrue(input.arm());
            service.pagerInput(move);
            assertEquals(-80, input.distanceX(), .001f);
            assertEquals(-80, input.distanceY(), .001f);
            down.recycle();
            move.recycle();
            preview.image = null;
        }
    }

    @Test public void oddAndFractionalBootDimensionsUseTheRoundedGuestExtent() {
        Context context = ApplicationProvider.getApplicationContext();
        FrameLayout root = new FrameLayout(context);
        PodVideoViewport layer = new PodVideoViewport(root, root,
                new PodMediaStartupPreview(context, null, null), () -> {});
        layer.boot(451, 451, 2, true);
        assertEquals(452, layer.getLayoutParams().width);
        assertEquals(451, 452 * layer.getScaleX(), .001f);
        layer.boot(1080, 2400, 2.75f, false);
        assertEquals(1081, layer.getLayoutParams().width);
        assertEquals(2401, layer.getLayoutParams().height);
        layer.resize(0, 0);
        assertEquals(1080, 1081 * layer.getScaleX(), .001f);
        assertEquals(2400, 2401 * layer.getScaleY(), .001f);
    }
}
