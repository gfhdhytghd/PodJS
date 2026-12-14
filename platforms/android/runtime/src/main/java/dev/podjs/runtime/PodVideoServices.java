package dev.podjs.runtime;

import android.content.Context;
import android.content.Intent;
import android.content.ComponentName;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.os.Build;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.view.TextureView;
import android.graphics.Outline;
import android.view.ViewOutlineProvider;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.graphics.Bitmap;
import android.graphics.Matrix;
import android.media.AudioManager;

import androidx.media3.common.MediaItem;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.MergingMediaSource;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/** One bounded Media3 video session. All player and view operations run on main. */
public final class PodVideoServices implements AutoCloseable {
    public interface Callback extends VideoFrameObserver { void complete(JSONObject value); }
    private void mediaGate(boolean active) {
        boolean before=HostWorkPriority.DEVICE.mediaActive();
        HostWorkPriority.DEVICE.foregroundMedia(this,active);
        if(mediaPrefixCache!=null)mediaPrefixCache.foregroundBusy(this,active&&(player==null||!hasRenderedFirstFrame||player.getPlaybackState()==Player.STATE_BUFFERING));
        boolean after=HostWorkPriority.DEVICE.mediaActive();
        if(before!=after)try{PodBenchmark.begin("background_gate",new JSONObject().put("state",after?"paused":"running").put("reason",after?"foreground_media":"media_stopped"));}catch(Exception ignored){}
    }
    private final Context context;
    private Runnable progressObserver=()->{};
    private final Handler main = new Handler(Looper.getMainLooper());
    private final File mediaRoot;
    private final PodMediaPrefixCache mediaPrefixCache;
    private final PodVideoDecoderBudget decoderBudget;
    private boolean decoderLease;
    private ExoPlayer player;
    // Borrowed from the playback service; background playback owns its lifetime.
    private PodMediaAudioPolicy audioPolicy;
    private PodVideoAudioStop audioStop;
    private PodVideoAdmissionRetry admissionRetry;
    private PodBenchmark.VideoAction benchmarkAction;
    private boolean benchmarkFramePending;
    private TextureView videoView;
    private final PodVideoDirectOutput direct = new PodVideoDirectOutput(main);
    private Matrix appliedVideoMatrix;
    private AutoCloseable surfaceCharge;
    private boolean surfaceCommitted;
    private View videoBackground;
    private boolean opaqueBackdrop;
    private ViewGroup parent;
    private ImageView backdrop;
    private Bitmap backdropBitmap;
    private float rotationDeg, scaleRotationDeg;
    private final PodVideoTransformCache geometry=new PodVideoTransformCache();
    private String scaleMode = "standard";
    private float panX, panY;
    private Callback prepareCallback;
    private String state = "idle";
    private String playbackErrorCode;
    private int playbackErrorMirrorIndex;
    private boolean hasRenderedFirstFrame;
    private long completedLoops;
    private int observedTextureFrames;
    private PodVideoFrameStats frameStats;
    private PodVideoAnalytics analytics;
    private int statsSequence;
    private boolean statsWindowLogged;
    private boolean boundsVisible=true;
    private long prepareStartedMs;
    private boolean firstRevealLogged;
    private int prepareSequence;
    private JSONObject frameSource;
    private boolean closed;
    private boolean autoplay;
    private boolean backgroundPlayback, lifecyclePaused;
    private ServiceConnection connection;
    private PodVideoPlaybackService playbackService;
    private Player.Listener playerListener;
    private float density;

    public PodVideoServices(Context context) {
        this(context, new PodVideoDecoderBudget(PodVideoSessionServices.MAX_SESSIONS));
    }

    PodVideoServices(Context context, PodVideoDecoderBudget decoderBudget) {
        this(context,decoderBudget,null);
    }
    PodVideoServices(Context context, PodVideoDecoderBudget decoderBudget, PodMediaPrefixCache cache) {
        if (context == null) throw new IllegalArgumentException("context_required");
        this.context = context.getApplicationContext();
        this.decoderBudget = decoderBudget;
        this.mediaPrefixCache=cache;
        try { mediaRoot = PodTakeover.filesRoot(this.context).getCanonicalFile(); }
        catch (IOException e) { throw new IllegalStateException("service_root_unavailable", e); }
        density = PodDisplay.density(this.context.getResources());
    }

    void onViewportScaled() { direct.interactive(); }

    void setViewportDensity(float density) { this.density = density; }

    /** Installs a non-interactive video texture below the transparent PodJS controls. */
    public void attachToParent(ViewGroup host) {
        main.post(() -> {
            if (closed || host == null) return;
            parent = host;
            if (videoView == null) {
                videoView = new PodObservedTextureView(context, (output,texture) -> {
                    if(output!=videoView||closed)return;
                    direct.textureUpdated(texture);
                    if(!surfaceCommitted&&surfaceCharge!=null){PodMediaMemoryAccounting.commitResource(surfaceCharge);surfaceCommitted=true;}
                    if(benchmarkFramePending&&benchmarkAction!=null&&hasRenderedFirstFrame&&boundsVisible&&videoView.getAlpha()>0){
                        PodBenchmark.VideoAction action=benchmarkAction;final int own=prepareSequence;final long revision=output.outputRevision();benchmarkFramePending=false;
                        PodBenchmark.watchVideo(output,action,()->!closed&&output==videoView&&output.outputRevision()==revision&&prepareSequence==own&&boundsVisible&&hasRenderedFirstFrame&&output.getTranslationY()==0);
                    }
                    PodMediaStartupPreview preview=mediaPrefixCache==null?null:mediaPrefixCache.startupPreview;
                    if(preview!=null&&preview.needsTexture(frameSource)){
                        final int own=prepareSequence;final long revision=output.outputRevision();
                        output.afterUpdate(main,own,()->{
                            if(!closed&&output==videoView&&prepareSequence==own&&frameSource!=null)
                                preview.handoff(frameSource.optString("url"),output,()->!closed&&output==videoView&&output.outputRevision()==revision&&prepareSequence==own&&hasRenderedFirstFrame&&boundsVisible);
                        });
                    }
                    if(frameStats!=null)frameStats.updated(android.os.SystemClock.elapsedRealtimeNanos());
                    if(!hasRenderedFirstFrame||observedTextureFrames>=8)return;
                    observedTextureFrames++;
                    android.util.Log.i("PodVideoTiming","textureUpdated seq="+prepareSequence+" count="+observedTextureFrames+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs)+" producerNs="+texture.getTimestamp()+" alpha="+videoView.getAlpha()+" playing="+(player!=null&&player.isPlaying()));
                }) {
                    @Override public boolean onTouchEvent(android.view.MotionEvent event) { return false; }
                    @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) { return false; }
                };
                videoView.setClickable(false); videoView.setFocusable(false); videoView.setVisibility(View.GONE);
                int podIndex=host.getChildCount(); for(int i=0;i<host.getChildCount();i++) if(host.getChildAt(i) instanceof PodRuntimeView){podIndex=i;break;}
                videoBackground = new View(context); videoBackground.setBackgroundColor(android.graphics.Color.BLACK); videoBackground.setVisibility(View.GONE);
                host.addView(videoBackground, podIndex, new FrameLayout.LayoutParams(1, 1));
                host.addView(videoView, podIndex + 1, new FrameLayout.LayoutParams(1, 1));
            } else if (videoView.getParent() != host) {
                if (videoView.getParent() instanceof ViewGroup) ((ViewGroup) videoView.getParent()).removeView(videoView);
                if (videoBackground.getParent() instanceof ViewGroup) ((ViewGroup) videoBackground.getParent()).removeView(videoBackground);
                int podIndex=host.getChildCount(); for(int i=0;i<host.getChildCount();i++) if(host.getChildAt(i) instanceof PodRuntimeView){podIndex=i;break;}
                host.addView(videoBackground,podIndex); host.addView(videoView,podIndex+1);
            }
        });
    }

    public void dispatch(String method, JSONObject args, Callback callback) {
        ForegroundMediaCommand.dispatch(main, method, () -> {
            if (closed) { callback.fail("service_closed", "Video service is closed"); return; }
            try {
                switch (method) {
                    case "video.prepare": prepare(args, callback); break;
                    case "video.play": play(callback); break;
                    case "video.retire": retire(args,callback); break;
                    case "video.pause": pause(args,callback); break;
                    case "video.seek": seek(args, callback); break;
                    case "video.stop": stop(callback); break;
                    case "video.setBounds": bounds(args, callback); break;
                    case "video.frame.capture": captureFrame(args,callback); break;
                    case "video.frame.restore": restoreFrame(args,callback); break;
                    case "video.frame.clear": PodVideoFrameCache.IO.execute(()->{try{JSONObject result=new PodVideoFrameCache(mediaRoot).clear();main.post(()->callback.complete(result));}catch(Exception error){main.post(()->callback.fail("frame_unavailable","Frame cleanup unavailable"));}}); break;
                    case "video.captureBackdrop": captureBackdrop(args, callback); break;
                    case "video.setTransform": transform(args, callback); break;
                    case "video.setLoop": setLoop(args, callback); break;
                    case "video.setSpeed": setSpeed(args, callback); break;
                    case "video.setVolume": setVolume(args, callback); break;
                    case "video.state":
                        if (audioPolicy != null) audioPolicy.refresh();
                        callback.complete(state());
                        break;
                    default: callback.fail("unsupported_method", "Unsupported video method: " + method);
                }
            } catch (Exception e) { PodVideoFailure.record("legacy",PodVideoFailure.stage(method),errorCode(e),e,args,decoderBudget.inUse(),decoderBudget.limit(),videoView==null?"missing":videoView.isAttachedToWindow()?"attached":"detached","unknown"); if("video.prepare".equals(method)){prepareCallback=null;releasePlayer();state="error";} callback.fail(errorCode(e), e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()); }
        });
    }

    public void cancel(String method) {
        if (!"video.prepare".equals(method)) return;
        main.post(() -> { if (prepareCallback != null) { Callback c=prepareCallback; prepareCallback=null; c.fail("cancelled", "Video preparation cancelled"); releasePlayer(); state="stopped"; } });
    }
    public void pauseForLifecycle() { mediaGate(false); main.post(() -> { direct.discard(true); if (!backgroundPlayback) { lifecyclePaused=true; if(admissionRetry!=null)admissionRetry.suspend(); if(player!=null){player.pause(); state="paused";} } }); }

    private void prepare(JSONObject a, Callback cb) throws Exception {
        PodBenchmark.startup(PodBenchmark.videoPreparationSequence(a),"prepare_start");
        benchmarkAction=PodBenchmark.videoAction(a);benchmarkFramePending=benchmarkAction!=null;
        firstRevealLogged=false;prepareSequence++;android.util.Log.i("PodVideoTiming","prepareBegin seq="+prepareSequence);hasRenderedFirstFrame=false;observedTextureFrames=0; prepareStartedMs=android.os.SystemClock.elapsedRealtime(); playbackErrorCode=null;playbackErrorMirrorIndex=0;
        if(videoView==null || parent==null) throw new IllegalStateException("video_surface_unavailable");
        String videoUrl = a.optString("videoUrl", ""); String audioUrl = a.optString("audioUrl", "");
        if(videoUrl.isEmpty()&&!audioUrl.isEmpty())videoUrl=a.optString("url", "");
        String url = videoUrl.isEmpty() || audioUrl.isEmpty() ? source(a, "url") : sourceValue(videoUrl);
        if (!audioUrl.isEmpty()) audioUrl = sourceValue(audioUrl);
        if (!videoUrl.isEmpty()) videoUrl = sourceValue(videoUrl);
        if(!ensureSurfaceMemory()){cb.fail("decoder_admission_deferred","Video surface budget deferred");return;}
        if (prepareCallback != null) { prepareCallback.fail("cancelled", "Video preparation replaced"); prepareCallback=null; }
        releasePlayer();
        PodVideoCodecGate.PROCESS.reclaim(this,PodVideoCodecGate.PREWARM);
        if(!decoderBudget.acquire())throw new IllegalStateException("video_decoder_limit");
        decoderLease=true;
        JSONObject transform = a.optJSONObject("transform");
        if (transform != null) readTransform(transform);
        applyBounds(a.optJSONObject("bounds")); autoplay=a.optBoolean("autoplay", true); mediaGate(true); backgroundPlayback=a.optBoolean("backgroundPlayback",false); lifecyclePaused=false;
        Map<String,String> headers = headers(a.optJSONObject("headers"));
        analytics=new PodVideoAnalytics();analytics.startupSeq=PodBenchmark.videoPreparationSequence(a);
        analytics.clientGeneration=a.optLong("clientGeneration",0);
        analytics.preparation(analytics.startupSeq,prepareSequence,false);
        analytics.startup("prepare_admitted",android.os.SystemClock.elapsedRealtime()-prepareStartedMs);
        PodVideoHttpDataSources.PrepareGate prepareGate=new PodVideoHttpDataSources.PrepareGate(a.optBoolean("cacheOnlyPrepare",false));
        androidx.media3.datasource.DataSource.Factory sources=PodVideoHttpDataSources.playback(context,mediaPrefixCache,headers,a.optBoolean("bypassCache",false)&&!prepareGate.cacheOnly(),prepareGate);
        PodVideoAnalytics observer=analytics;
        DefaultMediaSourceFactory factory = new DefaultMediaSourceFactory(()->{androidx.media3.datasource.DataSource source=sources.createDataSource();source.addTransferListener(observer);return source;});
        MediaSource source;
        if (!videoUrl.isEmpty() && !audioUrl.isEmpty()) source = new MergingMediaSource(factory.createMediaSource(item(videoUrl, a.optString("type", ""))), factory.createMediaSource(item(audioUrl, "")));
        else source = factory.createMediaSource(item(url, a.optString("type", "")));
        prepareCallback=cb; state="preparing";
        final MediaSource preparedSource=source;
        if(backgroundPlayback && Build.VERSION.SDK_INT>=33 && context.checkSelfPermission("android.permission.POST_NOTIFICATIONS")!=PackageManager.PERMISSION_GRANTED) throw new SecurityException("notification_permission_denied");
        final Intent serviceIntent=new Intent(context,PodVideoPlaybackService.class);
        final ServiceConnection pendingConnection=new ServiceConnection(){
            public void onServiceConnected(ComponentName name,IBinder binder){
                if(connection!=this||closed)return;
                try {
                    PodVideoPlaybackService service=((PodVideoPlaybackService.LocalBinder)binder).service();
                    playbackService=service;
                    player=service.player();
                    audioPolicy=service.audioPolicy();audioStop=service.audioStop();
                    configurePlayer(a,preparedSource,prepareGate);
                    service.ensureMediaSession();
                } catch(Exception error){Callback pending=prepareCallback;prepareCallback=null;releasePlayer();state="error";if(pending!=null)pending.fail("prepare_failed",error.getMessage());}
            }
            public void onServiceDisconnected(ComponentName name){if(connection!=this)return;Callback pending=prepareCallback;prepareCallback=null;player=null;releasePlayer();state="error";if(pending!=null)pending.fail("service_disconnected","Video service disconnected");}
            public void onNullBinding(ComponentName name){onServiceDisconnected(name);}
        };
        connection=pendingConnection;
        if(backgroundPlayback) context.startForegroundService(serviceIntent);
        Intent binding=new Intent(serviceIntent).setAction("dev.podjs.runtime.BIND_VIDEO");
        // Registration is expensive on the first local bind. During switches
        // keep it ahead of prepare so it cannot contend with an active decoder.
        if (prepareSequence==1 && !backgroundPlayback) binding.putExtra(PodVideoPlaybackService.FIRST_LOCAL_PREPARE,true);
        if(!context.bindService(binding,pendingConnection,Context.BIND_AUTO_CREATE)) throw new IllegalStateException("video_service_unavailable");
    }
    static long initialPosition(JSONObject args,boolean cacheOnly) {
        // Old guests send resumePositionMs as metadata and seek separately.
        // Preserve the existing cache-only retry contract and the default
        // start position of streams without an explicit VOD checkpoint.
        if(cacheOnly)return Math.max(0,args.optLong("resumePositionMs",0));
        Object value=args.opt("initialPositionMs");
        if(!(value instanceof Number)||args.optBoolean("prewarm",false))return -1;
        double position=((Number)value).doubleValue();
        return position>0 && position<=Long.MAX_VALUE/1000 && position==Math.rint(position)
                ? (long)position : -1;
    }

    static void setInitialSource(ExoPlayer player,MediaSource source,JSONObject args,boolean cacheOnly) {
        long position=initialPosition(args,cacheOnly);
        if(position<0)player.setMediaSource(source);
        else player.setMediaSource(source,position);
    }

    private void configurePlayer(JSONObject a,MediaSource source,PodVideoHttpDataSources.PrepareGate prepareGate) throws Exception {
        if(player==null)throw new IllegalStateException("video_service_unavailable");
        android.util.Log.i("PodVideoTiming","playerAttached seq="+prepareSequence+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs));
        frameSource=new JSONObject(a.toString());
        final ExoPlayer session = player;
        final int generation=prepareSequence;
        final PodVideoAdmissionRetry recovery=playbackService.beginAdmissionRecovery(session,prepareGate,a.optBoolean("cacheOnlyAdmissionRetry",false));
        admissionRetry=recovery;
        final Callback frameCallback=prepareCallback;
        recovery.observe(analytics,()->{
            if(!matches(session,generation,recovery))return;
            final String code="resource_exhausted";
            state="error";playbackErrorCode=code;
            Callback pending=prepareCallback;prepareCallback=null;releasePlayer();
            if(videoView!=null)videoView.setVisibility(View.GONE);
            if(pending!=null)pending.fail(code,"Video decoder admission exhausted");
            if(frameCallback!=null)try{frameCallback.stateChanged(state());}catch(Exception ignored){}
        });
        final String cacheUri=a.optString("url");
        final PodMediaPrefixCache.Entry cached=mediaPrefixCache==null?null:mediaPrefixCache.registration(cacheUri);
        completedLoops = 0;
        frameStats=new PodVideoFrameStats();statsSequence=prepareSequence;statsWindowLogged=false;
        player.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(),true);
        player.setRepeatMode(a.optBoolean("loop", false) ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
        audioPolicy.respectSilentMode(a.optBoolean("respectSilentMode",false));
        audioPolicy.setVolume(1f, false);
        audioPolicy.observeVolume(()->{if(matches(session,generation,recovery)&&frameCallback!=null)try{frameCallback.volumeChanged(state());}catch(Exception ignored){}});
        playerListener=new Player.Listener() {
            { progressObserver=()->changed(false); }
            private boolean pendingProgress=false;
            private void changed(boolean periodic){
                if(!matches(session,generation,recovery))return;
                if(periodic)updateOutput();
                try{
                    if(frameCallback!=null){
                        if(periodic&&a.optBoolean("compactProgress")&&hasRenderedFirstFrame)
                            frameCallback.progress(PodVideoAnalytics.progress(session,generation,analytics));
                        else frameCallback.stateChanged(state());
                    }
                }catch(Exception ignored){}
                if(!pendingProgress&&(session.isPlaying()||session.getPlaybackState()==Player.STATE_BUFFERING)&&boundsVisible){pendingProgress=true;main.postDelayed(()->{pendingProgress=false;if(matches(session,generation,recovery)&&boundsVisible&&(session.isPlaying()||session.getPlaybackState()==Player.STATE_BUFFERING))changed(true);},400);}
            }
            private boolean rejectOversized(int width,int height){
                if(!matches(session,generation,recovery)||!PodVideoShortEdge.exceeds(a.optInt(PodVideoShortEdge.KEY),width,height))return false;
                state="error";playbackErrorCode=PodVideoShortEdge.ERROR;
                playbackErrorMirrorIndex=cached==null?0:cached.mirrorIndex();
                Callback pending=prepareCallback;prepareCallback=null;
                releasePlayer();
                if(videoView!=null)videoView.setVisibility(View.GONE);
                if(mediaPrefixCache!=null){
                    if(cached!=null)mediaPrefixCache.rejectResolution(cached);
                    else mediaPrefixCache.rejectResolution(cacheUri);
                }
                if(pending!=null)pending.fail(PodVideoShortEdge.ERROR,"Video exceeds the short-edge limit",playbackErrorMirrorIndex);
                try{if(frameCallback!=null)frameCallback.stateChanged(state());}catch(Exception ignored){}
                return true;
            }
            @Override public void onTracksChanged(androidx.media3.common.Tracks tracks){
                for(androidx.media3.common.Tracks.Group group:tracks.getGroups()){
                    if(group.getType()!=C.TRACK_TYPE_VIDEO)continue;
                    for(int i=0;i<group.length;i++)if(group.isTrackSelected(i)){
                        androidx.media3.common.Format format=group.getTrackFormat(i);
                        if(rejectOversized(format.width,format.height))return;
                    }
                }
            }
            @Override public void onEvents(Player ignored,Player.Events events){changed(false);}

            @Override public void onMediaItemTransition(MediaItem item, int reason) { if(matches(session,generation,recovery) && reason==Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT)completedLoops++; }
            @Override public void onRenderedFirstFrame() { if(matches(session,generation,recovery)){if(hasRenderedFirstFrame&&direct.hasLayer())return;androidx.media3.common.VideoSize size=player.getVideoSize();if(rejectOversized(size.width,size.height))return;hasRenderedFirstFrame=true;if(mediaPrefixCache!=null)mediaPrefixCache.foregroundBusy(PodVideoServices.this,false);if(mediaPrefixCache!=null)mediaPrefixCache.logPlaybackStats();try{if(frameCallback!=null)frameCallback.firstFrame(state());}catch(Exception ignored){}frameStats.playing(player.isPlaying(),android.os.SystemClock.elapsedRealtimeNanos());final int observedSequence=statsSequence;main.postDelayed(()->{if(matches(session,generation,recovery)&&statsSequence==observedSequence){logFrameStats("window");statsWindowLogged=true;}},8000);androidx.media3.common.Format decoded=player.getVideoFormat();if(decoded!=null)android.util.Log.i("PodVideoTiming","decoded mime="+("video/avc".equals(decoded.sampleMimeType)?"avc":"video/hevc".equals(decoded.sampleMimeType)?"hevc":"other")+" width="+decoded.width+" height="+decoded.height);if(boundsVisible&&!firstRevealLogged){firstRevealLogged=true;android.util.Log.i("PodVideoTiming","surfaceReveal seq="+prepareSequence+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs));} if(videoView!=null)videoView.setAlpha(boundsVisible?1f:0f); if(videoBackground!=null)videoBackground.setAlpha(boundsVisible?1f:0f); android.util.Log.i("PodVideoTiming","firstFrame prepareMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs));} }
            @Override public void onVideoSizeChanged(androidx.media3.common.VideoSize size){if(!rejectOversized(size.width,size.height)&&matches(session,generation,recovery))fitVideo();}
            @Override public void onPlaybackStateChanged(int s) { if(!matches(session,generation,recovery))return; if(mediaPrefixCache!=null)mediaPrefixCache.foregroundBusy(PodVideoServices.this,s==Player.STATE_BUFFERING||!hasRenderedFirstFrame); if(frameStats!=null&&hasRenderedFirstFrame)frameStats.buffering(s==Player.STATE_BUFFERING,android.os.SystemClock.elapsedRealtimeNanos()); if (s==Player.STATE_BUFFERING) { if (player.getPlayWhenReady()) state="buffering"; } else if(s==Player.STATE_READY && player!=null && player.isPlaying()) state="playing"; else if(s==Player.STATE_ENDED) { state="ended"; if(analytics!=null)analytics.completed(prepareSequence,player.getCurrentPosition(),player.getDuration());mediaGate(false); if(videoView!=null)videoView.setKeepScreenOn(false); } else if(s==Player.STATE_READY && !"paused".equals(state)) state="ready"; if (s==Player.STATE_READY && prepareCallback != null) { Callback c=prepareCallback; prepareCallback=null; try { c.complete(state()); } catch (Exception e) { c.fail("video_error", e.getMessage()); } } }
            @Override public void onIsPlayingChanged(boolean playing) { if(!matches(session,generation,recovery))return; if(frameStats!=null)frameStats.playing(playing&&hasRenderedFirstFrame,android.os.SystemClock.elapsedRealtimeNanos()); if (playing) state="playing"; else if (state.equals("playing")) state="paused"; }
            @Override public void onPlayerError(PlaybackException error) {
                if(!matches(session,generation,recovery))return;
                if(PodVideoCodecGate.isAdmissionDenied(error)){
                    if(!recovery.active())return;
                    recovery.defer();playbackErrorCode=null;
                    state=lifecyclePaused||recovery.suspended()?"paused":"preparing";
                    try{if(frameCallback!=null)frameCallback.stateChanged(state());}catch(Exception ignored){}
                    return;
                }
                PodVideoFailure.record("legacy",prepareCallback==null?"playback":"prepare",PodVideoAnalytics.errorCode(error),error,a,decoderBudget.inUse(),decoderBudget.limit(),videoView==null?"missing":videoView.isAttachedToWindow()?"attached":"detached",analytics==null?"unknown":analytics.contentKind());
                state="error";playbackErrorCode=PodVideoAnalytics.errorCode(error);
                try{if(frameCallback!=null)frameCallback.stateChanged(state());}catch(Exception ignored){}
                Callback c=prepareCallback;prepareCallback=null;releasePlayer();
                if(c!=null)c.fail(playbackErrorCode,"Video playback failed");
                if(videoView!=null)videoView.setVisibility(View.GONE);
            }
        };
        player.addListener(playerListener);
        state=lifecyclePaused?"paused":"preparing"; if(videoView!=null)videoView.setKeepScreenOn(true);
        setInitialSource(player,source,a,prepareGate.cacheOnly());
        playbackService.observeVideo(analytics);
        player.setVideoTextureView(videoView); android.util.Log.i("PodVideoTiming","prepareCall seq="+prepareSequence+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs));player.prepare();
        if(analytics!=null){analytics.stage("dispatched");analytics.startup("prepare_dispatched",-1);}
        if (autoplay && !lifecyclePaused) player.play(); else player.pause();
        recovery.initialized();
    }
    private boolean matches(ExoPlayer expected,int generation,PodVideoAdmissionRetry recovery){
        return !closed&&player==expected&&prepareSequence==generation&&admissionRetry==recovery;
    }
    private MediaItem item(String url, String type) { MediaItem.Builder b=new MediaItem.Builder().setUri(Uri.parse(url)); if(!type.isEmpty()) b.setMimeType(type); return b.build(); }
    private void play(Callback c) throws Exception { require();if(audioStop!=null)audioStop.cancel(); mediaGate(true);android.util.Log.i("PodVideoTiming","playCall seq="+prepareSequence+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs)); lifecyclePaused=false;audioPolicy.setHeldMuted(false);if(videoView!=null)videoView.setKeepScreenOn(true);player.play();if(admissionRetry!=null)admissionRetry.resume(); c.complete(state()); }
    private void retire(JSONObject args,Callback callback) throws Exception {
        direct.discard(true);
        if(admissionRetry!=null)admissionRetry.suspend();
        PodBenchmark.cancelVideo(videoView);
        mediaGate(args.optBoolean("handoff",false)&&!lifecyclePaused);
        if(prepareCallback != null) { Callback pending=prepareCallback;prepareCallback=null;detachPlayer(false);pending.fail("cancelled","Video retired"); }
        if(player != null) { if(audioPolicy!=null)audioPolicy.setHeldMuted(true);else player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_AUDIO,true).build()); player.pause(); }
        state="paused"; boundsVisible=false;
        if(videoView != null) { videoView.setAlpha(0f); videoView.setKeepScreenOn(false); }
        if(videoBackground != null) videoBackground.setAlpha(0f);
        mediaGate(args.optBoolean("handoff",false)&&!lifecyclePaused);
        callback.complete(state());
    }
    private void pause(JSONObject args,Callback c) throws Exception { if(admissionRetry!=null)admissionRetry.suspend();mediaGate(args.optBoolean("handoff",false)&&!lifecyclePaused); if(player==null){c.complete(state());return;} if(audioStop!=null)audioStop.arm(args,prepareSequence);player.pause();PodBenchmark.playerPaused(args,player.getPlayWhenReady(),prepareSequence); if(videoView!=null)videoView.setKeepScreenOn(false); state="paused"; c.complete(state()); }
    private void seek(JSONObject a, Callback c) throws Exception { require(); long p=a.optLong("positionMs", -1); if(p<0) throw new IllegalArgumentException("invalid_position"); player.seekTo(p); c.complete(state()); }
    private void stop(Callback c) throws Exception { releasePlayer(); clearBackdrop(); state="stopped"; if(videoView!=null){videoView.setVisibility(View.GONE);videoView.setKeepScreenOn(false);} c.complete(state()); }
    boolean ensureSurfaceMemory(){
        if(surfaceCharge!=null)return true;
        android.util.DisplayMetrics screen=context.getResources().getDisplayMetrics();
        surfaceCharge=PodMediaMemoryAccounting.reserveResource(this,0,PodVideoCodecGate.CURRENT,PodMediaMemoryBudget.Kind.SURFACE,Math.max(1L,(long)screen.widthPixels*screen.heightPixels)*12);
        return surfaceCharge!=null;
    }
    private void bounds(JSONObject b, Callback c) throws Exception { if(b!=null&&b.optBoolean("visible",true)&&b.optDouble("width",0)>0&&b.optDouble("height",0)>0&&!ensureSurfaceMemory()){c.fail("decoder_admission_deferred","Video surface budget deferred");return;}boolean wasVisible=boundsVisible;applyBounds(b);if(wasVisible!=boundsVisible)progressObserver.run();PodBenchmark.VideoAction action=PodBenchmark.videoAction(b);if(action!=null&&hasRenderedFirstFrame&&videoView!=null&&videoView.getTranslationX()==0&&videoView.getTranslationY()==0){final int own=prepareSequence;PodBenchmark.present(videoView,action.event("snap_back"),()->prepareSequence==own&&boundsVisible&&hasRenderedFirstFrame&&videoView.getTranslationX()==0&&videoView.getTranslationY()==0);}c.complete(state()); }
    private void captureFrame(JSONObject args,Callback callback)throws Exception {
        String key=PodVideoFrameCache.key(args),binding=PodVideoFrameCache.binding(args.getJSONObject("source"),mediaPrefixCache);
        if(player==null||!hasRenderedFirstFrame||prepareSequence!=args.optLong("sourceGeneration",-1)||!binding.equals(PodVideoFrameCache.binding(frameSource,mediaPrefixCache))){callback.complete(new JSONObject().put("available",false));return;}
        AutoCloseable memory=PodMediaMemoryAccounting.reserveResource(this,prepareSequence,PodVideoCodecGate.OTHER,PodMediaMemoryBudget.Kind.FRAME_CAPTURE,PodVideoFrameCache.CAPTURE_PROMISE_BYTES);
        if(memory==null){callback.complete(new JSONObject().put("available",false));return;}
        PodVideoFrameCache.captureAndSave(mediaRoot, key, binding, prepareSequence, player.getCurrentPosition(),
                videoView, direct, args, memory, main, callback::complete);
    }

    private void restoreFrame(JSONObject args,Callback callback)throws Exception {
        String key=PodVideoFrameCache.key(args),binding=PodVideoFrameCache.binding(args.getJSONObject("source"),mediaPrefixCache);
        PodVideoFrameCache.IO.execute(()->{try{JSONObject result=new PodVideoFrameCache(mediaRoot).restore(key,binding);main.post(()->callback.complete(result));}catch(Exception error){main.post(()->callback.fail("frame_unavailable","Frame snapshot unavailable"));}});
    }
    private void captureBackdrop(JSONObject args, Callback c) throws Exception {
        if(parent==null)throw new IllegalStateException("video_surface_unavailable");
        boolean opaque=args.optBoolean("opaque",false);
        Bitmap shot;
        if(opaque) {
            // Native textures are BELOW PodRuntimeView. A black JS rectangle
            // would cover the video. Keep this stationary, opaque native floor
            // below every slot, including during unready/cancelled handoffs.
            shot=Bitmap.createBitmap(1,1,Bitmap.Config.ARGB_8888);
            shot.eraseColor(android.graphics.Color.BLACK);
        } else {
            PodRuntimeView pod=parent instanceof PodVideoViewport ? ((PodVideoViewport)parent).runtime() : null;
            for(int i=0;i<parent.getChildCount();i++)if(parent.getChildAt(i) instanceof PodRuntimeView){pod=(PodRuntimeView)parent.getChildAt(i);break;}
            if(pod==null)throw new IllegalStateException("pod_surface_unavailable");
            shot=pod.getBitmap();if(shot==null)throw new IllegalStateException("backdrop_unavailable");
        }
        clearBackdrop();opaqueBackdrop=opaque;backdropBitmap=shot;
        if(backdrop==null){backdrop=new ImageView(context);backdrop.setScaleType(ImageView.ScaleType.FIT_XY);parent.addView(backdrop,0,new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,FrameLayout.LayoutParams.MATCH_PARENT));}
        backdrop.setImageBitmap(shot);backdrop.setAlpha(1f);backdrop.setVisibility(View.VISIBLE);
        c.complete(new JSONObject().put("ok",true));
    }
    private void clearBackdrop(){opaqueBackdrop=false;if(backdrop!=null){backdrop.setImageDrawable(null);backdrop.setVisibility(View.GONE);}if(backdropBitmap!=null&&!backdropBitmap.isRecycled())backdropBitmap.recycle();backdropBitmap=null;}
    private void transform(JSONObject a, Callback c)throws Exception {readTransform(a);fitVideo();c.complete(state()); }
    private void readTransform(JSONObject a)throws Exception { String mode=a.optString("scaleMode","standard");if(!mode.equals("standard")&&!mode.equals("expanded")&&!mode.equals("shrunk"))throw new IllegalArgumentException("invalid_scale_mode");float rot=(float)a.optDouble("rotationDeg",0);if(!Float.isFinite(rot)||Math.abs(rot)>100000)throw new IllegalArgumentException("invalid_rotation");float scaleRot=(float)a.optDouble("scaleRotationDeg",rot);if(!Float.isFinite(scaleRot)||Math.abs(scaleRot)>100000)throw new IllegalArgumentException("invalid_scale_rotation");rotationDeg=Math.round(rot*100f)/100f;scaleRotationDeg=Math.round(scaleRot*100f)/100f;scaleMode=mode;panX=(float)a.optDouble("panX",0);panY=(float)a.optDouble("panY",0);if(!Float.isFinite(panX)||!Float.isFinite(panY))throw new IllegalArgumentException("invalid_pan"); }
    private void setLoop(JSONObject a, Callback c)throws Exception { require(); Object loop=a.opt("loop"); if(!(loop instanceof Boolean))throw new IllegalArgumentException("loop_must_be_boolean"); player.setRepeatMode((Boolean)loop?Player.REPEAT_MODE_ONE:Player.REPEAT_MODE_OFF); c.complete(state()); }
    private void setSpeed(JSONObject a, Callback c)throws Exception { require(); player.setPlaybackSpeed(PodVideoSpeed.parse(a)); c.complete(state()); }
    private void setVolume(JSONObject a, Callback c)throws Exception {PodVideoSystemAudio.update(context,a);c.complete(state());}
    private void applyBounds(JSONObject b) { if(videoView==null||b==null)return; if(backdrop!=null)backdrop.setVisibility(opaqueBackdrop||b.optDouble("translateX",0)!=0?View.VISIBLE:View.GONE);
        JSONObject pager=b.optJSONObject("pagerOffset");
        double pagerX=pager==null?0:pager.optDouble("x",0);
        int x=dp(b.optDouble("x",0)+b.optDouble("translateX",0)-pagerX),y=dp(b.optDouble("y",0)),w=dp(b.optDouble("width",0)),h=dp(b.optDouble("height",0));
        float tx=(float)pagerX*density,ty=(float)b.optDouble("translateY",0)*density;
        float clipOffsetY=pager==null?ty:(float)pager.optDouble("y",0)*density;
        // Pager movement uses view translation on both axes, leaving route layout in place.
        FrameLayout.LayoutParams current=(FrameLayout.LayoutParams)videoView.getLayoutParams(); boolean relayout=current==null||current.leftMargin!=x||current.topMargin!=y||current.width!=Math.max(0,w)||current.height!=Math.max(0,h);
        FrameLayout.LayoutParams p=new FrameLayout.LayoutParams(Math.max(0,w),Math.max(0,h));p.leftMargin=x;p.topMargin=y; if(relayout)videoView.setLayoutParams(p); videoView.setTranslationX(tx); videoView.setTranslationY(ty); boundsVisible=b.optBoolean("visible",true);
        // Keep the TextureView surface alive while hidden: GONE during a handoff
        // prevents a replacement decoder from producing its first frame.
        videoView.setVisibility(w>0&&h>0?View.VISIBLE:View.GONE); videoView.setAlpha(boundsVisible&&hasRenderedFirstFrame?1f:0f);
        if(boundsVisible&&hasRenderedFirstFrame&&!firstRevealLogged){firstRevealLogged=true;android.util.Log.i("PodVideoTiming","surfaceReveal seq="+prepareSequence+" elapsedMs="+(android.os.SystemClock.elapsedRealtime()-prepareStartedMs));}
        // The round clip stays fixed to the screen while the surface is translated.
        JSONObject clip=b.optJSONObject("roundClip"); if(clip!=null){final float r=(float)clip.optDouble("radius",0)*density; final float cx=(float)clip.optDouble("cx",w/(2*density))*density-tx,cy=(float)clip.optDouble("cy",h/(2*density))*density-clipOffsetY; videoView.setClipToOutline(r>0); videoView.setOutlineProvider(new ViewOutlineProvider(){public void getOutline(View v,Outline o){o.setRoundRect((int)(cx-r),(int)(cy-r),(int)(cx+r),(int)(cy+r),r);}}); } else videoView.setClipToOutline(false);
        if (relayout || !boundsVisible) direct.discard(true);
        else if (direct.hasLayer()) { direct.syncPose(); if (tx != 0 || ty != 0) direct.interactive(); }
        if(videoBackground!=null){if(relayout)videoBackground.setLayoutParams(new FrameLayout.LayoutParams(p));videoBackground.setTranslationY(ty);videoBackground.setVisibility(videoView.getVisibility());videoBackground.setAlpha(videoView.getAlpha());videoBackground.setOutlineProvider(videoView.getOutlineProvider());videoBackground.setClipToOutline(videoView.getClipToOutline());} if(relayout)fitVideo(); }
    private void updateOutput(){
        PodMediaStartupPreview preview = mediaPrefixCache == null ? null : mediaPrefixCache.startupPreview;
        direct.update(player, videoView, appliedVideoMatrix, !closed && !lifecyclePaused && boundsVisible
                && hasRenderedFirstFrame && observedTextureFrames > 0 && !benchmarkFramePending
                && (preview == null || !preview.needsTexture(frameSource)), prepareSequence);
    }
    private void fitVideo(){
        if(player==null||videoView==null||videoView.getLayoutParams()==null)return;
        androidx.media3.common.VideoSize size=player.getVideoSize();int w=videoView.getLayoutParams().width,h=videoView.getLayoutParams().height;
        if(size.width<=0||size.height<=0||w<=0||h<=0)return;
        float vw=size.width*size.pixelWidthHeightRatio, vh=size.height;
        Matrix transform=geometry.get(w,h,vw,vh,rotationDeg,scaleRotationDeg,scaleMode,dp(panX),dp(panY));
        appliedVideoMatrix = transform;
        videoView.setTransform(transform);
        if (direct.hasLayer()) updateOutput();
        // A paused single-player fallback has no decoder buffer to invalidate
        // its display list. Match retained sessions when applying a transform.
        videoView.invalidate();
    }
    static Matrix videoTransform(float w,float h,float vw,float vh,float rotation,String mode,float panX,float panY) {
        return videoTransform(w,h,vw,vh,rotation,rotation,mode,panX,panY);
    }
    static Matrix videoTransform(float w,float h,float vw,float vh,float rotation,float scaleRotation,String mode,float panX,float panY) {
        return videoTransformWithScale(w,h,vw,vh,rotation,videoScale(w,h,vw,vh,scaleRotation,mode),panX,panY);
    }
    static float videoScale(float w,float h,float vw,float vh,float scaleRotation,String mode) {
        double angle=Math.toRadians(scaleRotation),ca=Math.abs(Math.cos(angle)),sa=Math.abs(Math.sin(angle));
        float rotatedW=(float)(vw*ca+vh*sa),rotatedH=(float)(vw*sa+vh*ca);
        float factor="expanded".equals(mode)?Math.max(w/rotatedW,h/rotatedH):Math.min(w/rotatedW,h/rotatedH);
        if("shrunk".equals(mode))factor=Math.min(factor,(float)(Math.min(w,h)/Math.hypot(vw,vh)));
        return factor;
    }
    static Matrix videoTransformWithScale(float w,float h,float vw,float vh,float rotation,float factor,float panX,float panY) {
        Matrix matrix=new Matrix(); matrix.setScale(vw*factor/w,vh*factor/h,w/2,h/2);
        matrix.postRotate(rotation,w/2,h/2); matrix.postTranslate(panX,panY); return matrix;
    }
    private int dp(double v) { if(!Double.isFinite(v)) throw new IllegalArgumentException("invalid_bounds"); return Math.max(-100000,Math.min(100000,(int)Math.round(v*density))); }
    private void require(){if(player==null)throw new IllegalStateException("video_not_ready");}
    private JSONObject state() throws Exception { if(analytics!=null&&player!=null&&player.getPlaybackState()==Player.STATE_ENDED)analytics.completed(prepareSequence,player.getCurrentPosition(),player.getDuration()); return PodVideoSystemAudio.snapshot(context,audioPolicy,new JSONObject().put("appliedVolume",player==null?null:player.getVolume()).put("audioTrackSelected",player!=null&&player.getAudioFormat()!=null).put("metrics",analytics==null?null:analytics.snapshot()).put("ok",true).put("playWhenReady",player!=null&&player.getPlayWhenReady()).put("nativePlaybackState",player==null?0:player.getPlaybackState()).put("playbackSuppressionReason",player==null?0:player.getPlaybackSuppressionReason()).put("loading",player!=null&&player.isLoading()).put("isBuffering",player!=null&&player.getPlaybackState()==Player.STATE_BUFFERING).put("state",state).put("hasRenderedFirstFrame",hasRenderedFirstFrame).put("sourceGeneration",prepareSequence).put("decoderAdmissionDeferred",admissionRetry!=null&&admissionRetry.deferred()).put("completedLoops",completedLoops).put("loop",player!=null&&player.getRepeatMode()==Player.REPEAT_MODE_ONE).put("speed",player==null?1:player.getPlaybackParameters().speed).put("errorCode", "error".equals(state)?playbackErrorCode:null).put("mirrorIndex", "error".equals(state)&&PodVideoShortEdge.ERROR.equals(playbackErrorCode)?playbackErrorMirrorIndex:null).put("bufferedMs",player==null?0:Math.max(0,player.getBufferedPosition()-player.getCurrentPosition())).put("networkStalled",analytics!=null&&analytics.networkStalled()).put("positionMs",player==null?0:player.getCurrentPosition()).put("durationMs",player==null?0:Math.max(0,player.getDuration())).put("width",player==null?0:player.getVideoSize().width).put("height",player==null?0:player.getVideoSize().height)); }
    private String source(JSONObject a,String key)throws Exception{String s=a.optString(key,"");if(s.isEmpty())throw new IllegalArgumentException("missing_url");return sourceValue(s);}
    private String sourceValue(String s)throws Exception{if(mediaPrefixCache!=null&&(mediaPrefixCache.owns(s)||mediaPrefixCache.ownsLocal(s)))return s;if(s.startsWith("http://")||s.startsWith("https://")){Uri u=Uri.parse(s);if(u.getHost()==null)throw new IllegalArgumentException("invalid_url");return s;}File f=new File(mediaRoot,s).getCanonicalFile();if(s.startsWith("/")||!f.getPath().startsWith(mediaRoot.getPath()+File.separator)||!f.isFile())throw new SecurityException("invalid_media_path");return f.toURI().toString();}
    private Map<String,String> headers(JSONObject o)throws Exception{Map<String,String> m=new HashMap<>();if(o==null)return m; if(o.length()>32)throw new IllegalArgumentException("too_many_headers");int total=0;java.util.Iterator<String> i=o.keys();while(i.hasNext()){String k=i.next();String v=o.optString(k,null);if(v==null||k.length()>128||v.length()>65536||k.indexOf('\r')>=0||k.indexOf('\n')>=0||v.indexOf('\r')>=0||v.indexOf('\n')>=0)throw new IllegalArgumentException("invalid_headers");total+=k.length()+v.length();if(total>65536)throw new IllegalArgumentException("headers_too_large");m.put(k,v);}return m;}
    private void logFrameStats(String scope){
        if(player==null||frameStats==null)return;
        androidx.media3.exoplayer.DecoderCounters counters=player.getVideoDecoderCounters();
        if(counters!=null)counters.ensureUpdated();
        android.util.Log.i("PodVideoTiming","playbackStats seq="+statsSequence+" scope="+scope+" "+frameStats.summary(android.os.SystemClock.elapsedRealtimeNanos())
            +" decoderRendered="+(counters==null?-1:counters.renderedOutputBufferCount)+" decoderDropped="+(counters==null?-1:counters.droppedBufferCount)+" decoderSkipped="+(counters==null?-1:counters.skippedOutputBufferCount));
    }
    private void detachPlayer(boolean keepPlaying){
        appliedVideoMatrix = null;
        if(admissionRetry!=null)admissionRetry.detachObserver();
        if(!keepPlaying){
            if(playbackService!=null)playbackService.cancelAdmissionRecovery();
            if(admissionRetry!=null)admissionRetry.close();
        }
        admissionRetry=null;
        progressObserver=()->{};
        PodBenchmark.cancelVideo(videoView);
        if(!statsWindowLogged)logFrameStats("end");frameStats=null;
        if(audioPolicy!=null)audioPolicy.observeVolume(()->{});
        ExoPlayer previous=player;player=null;audioPolicy=null;audioStop=null;
        if(previous!=null){
            if(playerListener!=null)previous.removeListener(playerListener);
            // Stop feeding the codec before detaching its output. Some watch
            // decoders fail the surface switch mid-stream, then fail stop()
            // during Media3 release. A background handoff must keep playing.
            if(!keepPlaying)previous.stop();
            previous.clearVideoSurface();
            if(!keepPlaying){
                previous.clearMediaItems();
                if(playbackService!=null)playbackService.observeVideo(null);
                else if(analytics!=null){analytics.retireDecoder();previous.removeAnalyticsListener(analytics);previous.removeAnalyticsListener(analytics.playbackStats);}
            }
        }
        // Removing a direct SurfaceView destroys its BufferQueue. Wait until
        // clearVideoSurface has detached the renderer, including on handoff.
        direct.discard(false);
        // The service keeps the observer attached across a background handoff.
        analytics=null;playbackService=null;
        playerListener=null;
        ServiceConnection previousConnection=connection;connection=null;
        if(previousConnection!=null){try{context.unbindService(previousConnection);}catch(IllegalArgumentException ignored){}}
        if(!keepPlaying){context.stopService(new Intent(context,PodVideoPlaybackService.class));if(decoderLease){decoderLease=false;decoderBudget.release();}}
        if(videoView!=null)videoView.setVisibility(View.GONE);
        if(videoBackground!=null)videoBackground.setVisibility(View.GONE);
        if(prepareCallback!=null){Callback pending=prepareCallback;prepareCallback=null;pending.fail("cancelled","Video preparation cancelled");}
    }
    private void releasePlayer(){if(player!=null&&analytics!=null)analytics.retired(prepareSequence,player.getCurrentPosition(),player.getDuration(),player.getPlaybackState()==Player.STATE_ENDED);mediaGate(false);detachPlayer(false);if(videoView!=null)videoView.setKeepScreenOn(false);}
    @Override public void close(){closed=true;mediaGate(false);main.post(()->{detachPlayer(backgroundPlayback&&player!=null&&prepareCallback==null&&player.getPlayWhenReady());if(videoView!=null&&videoView.getParent() instanceof ViewGroup)((ViewGroup)videoView.getParent()).removeView(videoView);if(videoView!=null)videoView.setKeepScreenOn(false);videoView=null;PodMediaMemoryAccounting.close(surfaceCharge);surfaceCharge=null;if(videoBackground!=null&&videoBackground.getParent() instanceof ViewGroup)((ViewGroup)videoBackground.getParent()).removeView(videoBackground);videoBackground=null;clearBackdrop();if(backdrop!=null&&backdrop.getParent() instanceof ViewGroup)((ViewGroup)backdrop.getParent()).removeView(backdrop);backdrop=null;parent=null;state="idle";});}
    private static String errorCode(Exception e){return e instanceof PodVideoShortEdge.Rejected?PodVideoShortEdge.ERROR:e instanceof SecurityException?"permission_denied":e instanceof IllegalArgumentException?"invalid_argument":"video_decoder_limit".equals(e.getMessage())?"resource_exhausted":"video_error";}
}
