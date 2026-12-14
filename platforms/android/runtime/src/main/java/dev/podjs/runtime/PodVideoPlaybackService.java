package dev.podjs.runtime;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.IBinder;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

/** Foreground MediaSession owner used for opt-in background playback. */
public final class PodVideoPlaybackService extends MediaSessionService {
    public static final String ACTION_STOP = "dev.podjs.runtime.STOP_VIDEO";
    private MediaSession session;
    static final String FIRST_LOCAL_PREPARE="dev.podjs.runtime.FIRST_LOCAL_PREPARE";
    private ExoPlayer player;
    // Service-owned numeric observer; never hold the foreground host or its callbacks.
    private PodVideoAnalytics videoAnalytics;
    void observeVideo(PodVideoAnalytics next) {
        if(videoAnalytics==next)return;
        if(videoAnalytics!=null){
            if(player!=null){player.removeAnalyticsListener(videoAnalytics);player.removeAnalyticsListener(videoAnalytics.playbackStats);}
            videoAnalytics.retireDecoder();
        }
        videoAnalytics=next;
        if(player!=null&&next!=null){player.addAnalyticsListener(next);player.addAnalyticsListener(next.playbackStats);}
    }
    private PodVideoAdmissionRetry admissionRetry;
    PodVideoAdmissionRetry beginAdmissionRecovery(ExoPlayer expected,PodVideoHttpDataSources.PrepareGate prepareGate,boolean cacheOnlyOnDenial){
        if(expected!=player)throw new IllegalStateException("video_owner_changed");
        cancelAdmissionRecovery();
        admissionRetry=new PodVideoAdmissionRetry(expected,prepareGate,cacheOnlyOnDenial);return admissionRetry;
    }
    void cancelAdmissionRecovery(){if(admissionRetry!=null){admissionRetry.close();admissionRetry=null;}}
    private PodMediaAudioPolicy audioPolicy;
    private PodVideoAudioStop audioStop;
    private AutoCloseable bufferCharge;
    PodVideoAudioStop audioStop() { return audioStop; }
    PodMediaAudioPolicy audioPolicy() { return audioPolicy; }
    private final android.os.Binder localBinder = new LocalBinder();
    public final class LocalBinder extends android.os.Binder { public PodVideoPlaybackService service() { return PodVideoPlaybackService.this; } }
    public ExoPlayer player() { return player; }
    @Override public void onCreate() {
        super.onCreate();
        if (!PodTakeover.ready(this)) { stopSelf(); return; }
        NotificationManager manager=(NotificationManager)getSystemService(NOTIFICATION_SERVICE);
        manager.createNotificationChannel(new NotificationChannel("pod_video","Video playback",NotificationManager.IMPORTANCE_LOW));
        DefaultLoadControl loadControl=new DefaultLoadControl.Builder()
            .setTargetBufferBytes(PodVideoSessionServices.targetBufferBytes())
            .setPrioritizeTimeOverSizeThresholds(PodProcessMemoryBudget.limit()==0)
            .setBufferDurationsMs(1_000,4_000,100,250)
            .build();
        bufferCharge=PodMediaMemoryAccounting.reserveResource(this,0,PodVideoCodecGate.CURRENT,PodMediaMemoryBudget.Kind.COMPRESSED_BUFFER,PodVideoSessionServices.targetBufferBytes()+256*1024L);
        if(bufferCharge==null){stopSelf();return;}
        long createStarted=android.os.SystemClock.elapsedRealtime();
        audioStop=new PodVideoAudioStop();
        player=new ExoPlayer.Builder(this,audioStop.renderers(this)).setLoadControl(loadControl).build();
        player.addListener(new androidx.media3.common.Player.Listener(){@Override public void onPlaybackStateChanged(int state){if(state==androidx.media3.common.Player.STATE_READY)PodMediaMemoryAccounting.commitResource(bufferCharge);}});
        android.util.Log.i("PodVideoTiming","playerCreated durationMs="+(android.os.SystemClock.elapsedRealtime()-createStarted));
        audioPolicy=new PodMediaAudioPolicy(this, player);
        audioPolicy.observeMuteChanges(player::isPlaying, player::getVolume, new PodVideoMuteTelemetry());
    }
    // The local player can start loading on its playback thread while the
    // main thread registers the system controls. A background or external
    // entry must register before dispatching to MediaSessionService.
    void ensureMediaSession() {
        if (player==null || session!=null) return;
        session=new MediaSession.Builder(this,player).build();
        addSession(session);
    }
    @Override public MediaSession onGetSession(MediaSession.ControllerInfo controllerInfo) {
        ensureMediaSession();
        return session;
    }
    @Override public int onStartCommand(Intent intent,int flags,int id) { if (!PodTakeover.ready(this)) { stopSelf(); return Service.START_NOT_STICKY; } if(intent!=null&&ACTION_STOP.equals(intent.getAction())) { cancelAdmissionRecovery();if(player!=null)player.stop(); stopForeground(true);stopSelf(); return Service.START_NOT_STICKY; }
        ensureMediaSession();
        PendingIntent stop=PendingIntent.getService(this,0,new Intent(this,PodVideoPlaybackService.class).setAction(ACTION_STOP),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this,"pod_video")
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(getApplicationInfo().loadLabel(getPackageManager()))
            .setContentText("正在播放视频")
            .setOngoing(true)
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_pause,"停止",stop).build())
            .build();
        startForeground(1907,notification);
        super.onStartCommand(intent,flags,id);
        return Service.START_NOT_STICKY; }
    @Override public void onTaskRemoved(Intent rootIntent) { if(player==null||!player.getPlayWhenReady()) stopSelf(); }
    @Override public void onDestroy() { cancelAdmissionRecovery();stopForeground(true);if(audioPolicy!=null)audioPolicy.close();audioPolicy=null;if(session!=null)session.release(); if(player!=null)player.release();PodMediaMemoryAccounting.close(bufferCharge);bufferCharge=null;observeVideo(null); session=null;player=null;super.onDestroy(); }
    @Override public IBinder onBind(Intent intent) {
        if (!PodTakeover.ready(this)) return null;
        if ("dev.podjs.runtime.BIND_VIDEO".equals(intent.getAction())) {
            if (!intent.getBooleanExtra(FIRST_LOCAL_PREPARE,false)) ensureMediaSession();
            return localBinder;
        }
        ensureMediaSession();
        return super.onBind(intent);
    }
}
