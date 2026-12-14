package dev.podjs.runtime;

import android.content.Intent;
import androidx.media3.session.MediaSession;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ServiceController;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk={30,35},manifest=Config.NONE)
public class PodVideoLocalBindingTest {
    @Test public void aLocalBindCanDispatchBeforeRegistrationAndExternalClientsStillGetOneSession() {
        ServiceController<PodVideoPlaybackService> controller=Robolectric.buildService(PodVideoPlaybackService.class).create();
        PodVideoPlaybackService service=controller.get();
        try {
            assertNotNull(service.onBind(new Intent("dev.podjs.runtime.BIND_VIDEO")
                .putExtra("dev.podjs.runtime.FIRST_LOCAL_PREPARE",true)));
            assertNotNull(service.player());
            assertTrue(service.getSessions().isEmpty());
            MediaSession session=service.onGetSession(null);
            assertNotNull(session);
            assertSame(service.player(),session.getPlayer());
            assertSame(session,service.onGetSession(null));
            assertEquals(1,service.getSessions().size());
        } finally { controller.destroy(); }
        assertNull(service.onGetSession(null));
    }
    @Test public void playerCanBeginBufferingBeforeLocalSessionRegistration() {
        ServiceController<PodVideoPlaybackService> controller=Robolectric.buildService(PodVideoPlaybackService.class).create();
        PodVideoPlaybackService service=controller.get();
        try {
            assertNotNull(service.onBind(new Intent("dev.podjs.runtime.BIND_VIDEO")
                .putExtra(PodVideoPlaybackService.FIRST_LOCAL_PREPARE,true)));
            service.player().setMediaItem(androidx.media3.common.MediaItem.fromUri("file:///local-video.mp4"));
            service.player().prepare();
            service.player().play();
            assertTrue(service.getSessions().isEmpty());
            service.ensureMediaSession();
            service.ensureMediaSession();
            assertEquals(1,service.getSessions().size());
            MediaSession session=service.getSessions().get(0);
            assertSame(service.player(),session.getPlayer());
            assertTrue(session.getPlayer().getPlayWhenReady());
            assertSame(session,service.onGetSession(null));
        } finally { controller.destroy(); }
    }
    @Test public void cancelledFirstBindingNeverRegistersAReleasedPlayer() {
        ServiceController<PodVideoPlaybackService> controller=Robolectric.buildService(PodVideoPlaybackService.class).create();
        PodVideoPlaybackService service=controller.get();
        try {
            assertNotNull(service.onBind(new Intent("dev.podjs.runtime.BIND_VIDEO")
                .putExtra(PodVideoPlaybackService.FIRST_LOCAL_PREPARE,true)));
        } finally { controller.destroy(); }
        service.ensureMediaSession();
        assertNull(service.onGetSession(null));
        assertTrue(service.getSessions().isEmpty());
    }
    @Test public void normalReplacementRegistersBeforeTheBinderReturns() {
        ServiceController<PodVideoPlaybackService> controller=Robolectric.buildService(PodVideoPlaybackService.class).create();
        PodVideoPlaybackService service=controller.get();
        try {
            assertNotNull(service.onBind(new Intent("dev.podjs.runtime.BIND_VIDEO")));
            assertEquals(1,service.getSessions().size());
        } finally { controller.destroy(); }
    }
    @Test public void aBackgroundStartRegistersBeforeReturning() {
        ServiceController<PodVideoPlaybackService> controller=Robolectric.buildService(PodVideoPlaybackService.class).create();
        PodVideoPlaybackService service=controller.get();
        try {
            service.onStartCommand(new Intent(service,PodVideoPlaybackService.class),0,1);
            assertEquals(1,service.getSessions().size());
            assertSame(service.onGetSession(null),service.getSessions().get(0));
        } finally { controller.destroy(); }
    }
}
