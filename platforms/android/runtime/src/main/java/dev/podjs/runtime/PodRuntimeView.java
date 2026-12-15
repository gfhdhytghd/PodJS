package dev.podjs.runtime;

import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.content.res.AssetManager;
import android.graphics.SurfaceTexture;
import android.os.Handler;
import android.os.Looper;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.TextureView;
import android.view.ViewGroup;
import android.view.Window;
import android.view.Choreographer;
import android.util.Base64;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;

/** Native full-screen PodJS surface. Production assets are read only from the APK. */
public final class PodRuntimeView extends TextureView implements TextureView.SurfaceTextureListener {
    static {
        long began = PodStartupTrace.now();
        System.loadLibrary("podjs_android");
        PodStartupTrace.stage("libraryLoad", began);
    }
    private long host;
    private static final class HostLifetime {
        final long handle;
        HostLifetime(long handle) { this.handle = handle; }
    }
    private volatile HostLifetime hostLifetime;
    private HostLifetime rendererTimingOwner;
    private final Handler serviceHandler = new Handler(Looper.getMainLooper());
    private final PodFrameWorkPoster frameWork = new PodFrameWorkPoster(
        serviceHandler, this::canScheduleFrameWork, this::interactiveFrameWork,
        this::frameIntervalNanos);
    private final HostTurnQueue completionQueue = new HostTurnQueue(
        frameWork, System::nanoTime, frameWork::deadline);
    private final HostEffectPump effectPump=new HostEffectPump(
        ()->nativePollEffect(host),()->nativePollNet(host),this::dispatchHostEffect,this::handleNetwork,System::nanoTime);
    private PodHostWatchdog hangWatchdog;
    private HostLifetime queuedJobTurn;
    private boolean effectsPending;
    private HostLifetime queuedServiceTurn;
    private HostLifetime serviceRetry;
    private boolean rootSwipeEnabled = true;
    private final PodAccessibility accessibility;
    private boolean accessibilityEnabled;
    private final long[] accessibilityMetadata = new long[3];
    private final long viewBegan = android.os.SystemClock.elapsedRealtime();
    private boolean firstTextureLogged;
    private final PodRenderCheckpoint renderCheckpoint = new PodRenderCheckpoint();
    private long surfaceBegan;
    private boolean firstFrameLogged;
    private int bootGeneration;
    private boolean detached;
    private final ExecutorService boot = Executors.newSingleThreadExecutor();
    private final java.util.concurrent.FutureTask<Void> fontPreparation;
    private final PodServices services;
    private final PodRasterPager rasterPager;
    private final PodRasterRing rasterRing;
    private final PodFrameHint frameHint;
    private boolean rasterContact, warmInput;
    private void setWarmInput(boolean active) {
        if (warmInput == active) return;
        warmInput = active;
        if (host != 0) nativeSetWarmInput(host, active);
    }
    private final String targetId;
    private final PodCrownScroll crownScroll = new PodCrownScroll();
    private PodCrownVolume crownVolume;
    private void releaseCrownVolume() {
        if (crownVolume != null) crownVolume.close();
        crownVolume = null;
    }
    private boolean active = true;
    private boolean warmedDisplay;
    private Integer previousDisplayPriority;
    private void updateDisplayPriority(boolean interactive) {
        if(frameHint!=null)frameHint.active(interactive);
        int tid=android.os.Process.myTid();
        try {
            if (interactive && previousDisplayPriority==null) {
                int prior=android.os.Process.getThreadPriority(tid);
                if (prior>android.os.Process.THREAD_PRIORITY_DISPLAY) {
                    android.os.Process.setThreadPriority(tid,android.os.Process.THREAD_PRIORITY_DISPLAY);
                    previousDisplayPriority=prior;
                }
            } else if (!interactive && previousDisplayPriority!=null) {
                if(android.os.Process.getThreadPriority(tid)==android.os.Process.THREAD_PRIORITY_DISPLAY)
                    android.os.Process.setThreadPriority(tid,previousDisplayPriority);
                previousDisplayPriority=null;
            }
        } catch (SecurityException | IllegalArgumentException ignored) {}
    }
    private int lifecycleState;
    private boolean screenCheckpointRegistered;
    private final android.content.BroadcastReceiver screenCheckpoint = new android.content.BroadcastReceiver() {
        @Override public void onReceive(Context context, android.content.Intent intent) {
            if (!android.content.Intent.ACTION_SCREEN_OFF.equals(intent.getAction()) || host == 0) return;
            nativePostEvent(host, "{\"t\":\"checkpoint\",\"reason\":\"screen-off\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            // SCREEN_OFF can precede Activity.onPause. Run a nonvisual guest turn
            // inline so durable checkpoints complete before this receiver returns.
            hangPhase(MainThreadWatchdog.Phase.LIFECYCLE);
            try {pumpCheckpointServices(host);drainHostEffects(false,true);}
            finally {hangPhase(MainThreadWatchdog.Phase.IDLE);}
        }
    };
    private final ExecutorService network = Executors.newCachedThreadPool();
    private final Map<Integer, HttpURLConnection> requests = new ConcurrentHashMap<>();
    private boolean frameScheduled;
    private boolean previousFrameOom;
    private int activeTouchCount;
    private long touchGeneration;
    // HWUI can latch a TextureView buffer one traversal behind the producer.
    // Keep one final traversal after interactive updates stop, without a timer,
    // a guest frame or an extra texture upload. The next traversal during an
    // animation already provides this, so let scheduled frames run first.
    private boolean layerNeedsRefresh;
    private void refreshSettledLayer() {
        if (!layerNeedsRefresh || frameScheduled) return;
        layerNeedsRefresh = false;
        if (host == 0 || detached || !canScheduleFrameWork() || rasterContact || activeTouchCount != 0) return;
        if (traceFrames()) android.util.Log.i("PodFramePerf", "settleLayer");
        postInvalidateOnAnimation();
    }
    private void requestFrame() {
        if(Looper.myLooper()!=Looper.getMainLooper()){serviceHandler.post(this::requestFrame);return;}
        if(host==0||!active||frameScheduled)return;
        frameScheduled=true;Choreographer.getInstance().postFrameCallback(frameCallback);
    }
    private long preparationDeadline,preparationGeneration;
    private boolean preparationPosted;
    private final Runnable prepareAfterTraversal=this::runPreparation;
    private void postPreparation(long deadline){
        preparationDeadline=deadline;preparationGeneration=touchGeneration;
        if(!preparationPosted){preparationPosted=true;serviceHandler.post(prepareAfterTraversal);}
    }
    private void runPreparation(){
        preparationPosted=false;
        if(host==0||lifecycleState!=0||rasterContact&&!rasterPager.coldDrag()||touchGeneration!=preparationGeneration||activeTouchCount!=0||
                preparationDeadline-System.nanoTime()<=8_000_000L)return;
        boolean trace=traceFrames();
        if(trace)android.os.Trace.beginSection("PodJS.prepareAfterTraversal");
        try{nativePrepareFrame(host,preparationDeadline);}finally{if(trace)android.os.Trace.endSection();}
        if(host!=0){
            drainHostEffects(true);
            if(nativeNeedsFrame(host))requestFrame();
        }
    }
    private long idleFramePasses;
    private long previousVsync;
    private boolean traceFrames() {
        return (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
                && android.util.Log.isLoggable("PodFramePerf", android.util.Log.DEBUG);
    }
    private final FrameTimingWindow javaFramePerf = new FrameTimingWindow();
    private final Choreographer.FrameCallback frameCallback = new Choreographer.FrameCallback() {
        @Override public void doFrame(long frameTime) {
            if(rasterPager!=null&&rasterPager.active()){
                // The retained page owns this drag. Never replay its rotation on the next page.
                crownScroll.clear();
                frameScheduled=false;
                // Physical MOVE goes straight to the retained scene. Deferred
                // JS preparation resumes on UP, when the next frame is requested.
                return;
            }
            frameScheduled=false;
            if(android.util.Log.isLoggable("PodInput",android.util.Log.DEBUG)&&inputReceipt!=inputFrameReceipt){inputFrameReceipt=inputReceipt;if(inputFrameLogs++<512)android.util.Log.i("PodInput","frame receipt="+inputReceipt+" frames="+idleFramePasses+" active="+(active?1:0)+" epoch_ms="+System.currentTimeMillis());}
            if (host != 0 && active) {
                hangPhase(MainThreadWatchdog.Phase.FRAME);
                try {
                long frameBegan = android.os.SystemClock.elapsedRealtimeNanos();
                boolean enabled = accessibility.enabled();
                if (enabled != accessibilityEnabled) {
                    nativeAccessibilityEnabled(host, enabled); accessibilityEnabled = enabled;
                    if (!enabled) accessibility.clear();
                }
                boolean trace = traceFrames();
                boolean inputFree = (!rasterContact||rasterPager.coldDrag()) && activeTouchCount == 0;
                long idleDeadline = inputFree ? frameTime + frameIntervalNanos() : 0;
                if (activeTouchCount > 0) PodProcessMemoryBudget.noteInteraction();
                int rotary = crownScroll.take();
                boolean oom = nativeFrame(host, frameTime, trace, rotary);
                // A normal Handler message runs after this Choreographer's
                // traversal, including the TextureView/HWUI submission.
                if(inputFree && nativeNeedsPreparation(host)){
                    // A leading crown turn has no display deadline. Leave idle
                    // work to a real traversal rather than inventing a vsync.
                    if (frameTime == 0) requestFrame();
                    else postPreparation(idleDeadline);
                }
                if (oom) {
                    PodProcessMemoryBudget.recoverGuestMemory();
                    // Give a transient failure one recovery frame even when
                    // the last touch ended and the UI would otherwise idle.
                    if (!previousFrameOom) requestFrame();
                }
                previousFrameOom = oom;
                idleFramePasses++;
                long nativeDone = android.os.SystemClock.elapsedRealtimeNanos();
                if (enabled) {
                    byte[] semantics = nativeAccessibilitySnapshot(host, accessibilityMetadata);
                    if (semantics != null) accessibility.update(semantics, accessibilityMetadata);
                }
                long accessibilityDone = android.os.SystemClock.elapsedRealtimeNanos();
                if (!firstFrameLogged) {
                    firstFrameLogged = true;
                    android.util.Log.i("PodJSPerf", "firstMainFrameMs=" + (android.os.SystemClock.elapsedRealtime() - surfaceBegan));
                }
                drainHostEffects(true);
                long effectsDone = android.os.SystemClock.elapsedRealtimeNanos();
                services.pumpNotifications();
                long frameDone = android.os.SystemClock.elapsedRealtimeNanos();
                frameHint.report(frameDone-frameBegan);
                if (trace) {
                    android.util.Log.i("PodFramePerf", "callback vsyncNs=" + frameTime
                            + " intervalNs=" + (previousVsync == 0 ? 0 : frameTime - previousVsync)
                            + " beganNs=" + frameBegan + " endedNs=" + frameDone
                            + " nativeNs=" + (nativeDone - frameBegan) + " receipt=" + inputReceipt);
                    previousVsync = frameTime;
                } else {
                    previousVsync = 0;
                }
                FrameTimingWindow.Snapshot window = javaFramePerf.add(
                        frameBegan, nativeDone, accessibilityDone, effectsDone, frameDone);
                if (window != null) {
                    android.util.Log.i("PodJSPerf", "javaFrameWindow windowMs="
                        + nanosToMs(window.windowNanos) + " frames=" + window.frames
                        + " p50/p95/maxMs callbackTotal=" + distributionMs(window.callbackTotal)
                        + " native=" + distributionMs(window.nativeFrame)
                        + " accessibility=" + distributionMs(window.accessibility)
                        + " effects=" + distributionMs(window.effects)
                        + " notifications=" + distributionMs(window.notifications));
                }
                if (frameDone - frameBegan >= 50_000_000L) {
                    android.util.Log.i("PodJSPerf", "javaFrame totalMs=" + ((frameDone-frameBegan)/1_000_000.0)
                        + " nativeMs=" + ((nativeDone-frameBegan)/1_000_000.0)
                        + " accessibilityMs=" + ((accessibilityDone-nativeDone)/1_000_000.0)
                        + " effectsMs=" + ((effectsDone-accessibilityDone)/1_000_000.0)
                        + " notificationsMs=" + ((frameDone-effectsDone)/1_000_000.0));
                }
                } finally {
                    hangPhase(MainThreadWatchdog.Phase.IDLE);
                    scheduleJobContinuation(hostLifetime);
                }
            }
            if (active && host!=0 && (activeTouchCount>0||nativeNeedsFrame(host))) requestFrame();
            refreshSettledLayer();
        }
    };

    private boolean canScheduleFrameWork() {
        return lifecycleState == 0 && isAvailable() && getWindowVisibility() == VISIBLE;
    }

    private boolean interactiveFrameWork() {
        return activeTouchCount > 0 || rasterContact || frameScheduled;
    }

    private long frameIntervalNanos() {
        android.view.Display display = getDisplay();
        float refreshHz = display == null ? 60f : Math.max(1f, display.getRefreshRate());
        return (long)(1_000_000_000d / refreshHz);
    }

    private void requestDemandedFrame() {
        if (host != 0 && active && (activeTouchCount > 0 || nativeNeedsFrame(host))) requestFrame();
    }

    private static double nanosToMs(long nanos) { return nanos / 1_000_000.0; }
    private static String distributionMs(FrameTimingWindow.Distribution value) {
        return nanosToMs(value.p50) + "/" + nanosToMs(value.p95) + "/" + nanosToMs(value.max);
    }

    private void drainHostEffects(boolean foreground) {
        drainHostEffects(foreground,false);
    }
    private void drainHostEffects(boolean foreground,boolean checkpoint) {
        effectsPending=effectPump.drain(foreground,checkpoint);
        scheduleJobContinuation(hostLifetime);
    }
    private void dispatchHostEffect(String effect,boolean foreground) {
            try {
                JSONObject command = new JSONObject(effect);
                if ("haptic".equals(command.optString("t"))) { if (foreground) performHapticFeedback(6); }
                else if ("render.rasterPager".equals(command.optString("t"))) { if(foreground){rasterPager.configure(command);if(command.has("current")||!rasterPager.configured())rasterRing.configure(command);} }
                else if ("render.warmTextures".equals(command.optString("t"))) {
                    org.json.JSONArray list=command.getJSONArray("handles");
                    if(foreground&&list.length()<=10){
                        int[] handles=new int[list.length()];
                        for(int i=0;i<handles.length;i++)handles[i]=list.getInt(i);
                        warmedDisplay=handles.length>0;
                        updateDisplayPriority(warmedDisplay&&hasWindowFocus());
                        nativeWarmTextures(host,handles);
                    }
                }
                else if ("input.frameCrown".equals(command.optString("t"))) {
                    crownScroll.setAxisOnly(command.getBoolean("axisOnly"));
                }
                else if ("video.crown".equals(command.optString("t"))) {
                    int owner = command.getInt("owner");
                    if (command.getBoolean("enabled")) {
                        crownScroll.clear();
                        releaseCrownVolume();
                        if (lifecycleState == 0 && getParent() instanceof android.view.ViewGroup)
                            crownVolume = new PodCrownVolume((android.view.ViewGroup)getParent(), owner,
                                    command.optBoolean("guard"), shown -> {
                                if (host == 0) return;
                                String event = "{\"t\":\"video.crownVisible\",\"owner\":" + owner + ",\"visible\":" + shown + "}";
                                nativePostEvent(host, event.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                                requestFrame();
                            });
                    } else if (crownVolume != null && crownVolume.owner == owner) releaseCrownVolume();
                }
                else if ("navigation".equals(command.optString("t"))) {
                    nativeNavigationState(host, command.optBoolean("canGoBack", false));
                    rootSwipeEnabled = command.optBoolean("rootSwipeEnabled", true);
                    if (getParent() != null) getParent().requestDisallowInterceptTouchEvent(!canSwipeDismiss());
                }
                else if ("diagnostic.renderCheckpoint".equals(command.optString("t"))) {
                    long id=command.optLong("sequence"),now=System.nanoTime();
                    if(renderCheckpoint.begin(id,now,command.optBoolean("sampleAlpha",false))){
                        android.util.Log.i("PodRenderTiming","stage=hostApplied checkpoint="+id+" monoNs="+now+" guestEpochMs="+command.optLong("guestEpochMs"));
                        nativeRenderCheckpoint(host,id);
                    }
                }
                else if ("diagnostic.serviceCallback".equals(command.optString("t"))) {
                    String callback=command.optString("callback");
                    if(slowServiceCallbacks.enabled&&guestCallbackLogs++<64&&("resolve".equals(callback)||"reject".equals(callback)||"status".equals(callback))&&command.optLong("elapsedMs")>50)
                        android.util.Log.w("PodJSPerf","serviceCallback service="+ServiceResultTrace.exactMethod(command.optString("service"))+" callback="+callback+" elapsedMs="+command.optLong("elapsedMs"));
                }
                else if ("diagnostic.idleCounters".equals(command.optString("t"))) {
                    String counters=IdleDiagnostics.format(command,idleFramePasses);
                    if(counters!=null){android.util.Log.i("PodJSIdle",counters);idleFramePasses=0;}
                }
                else if ("diagnostic.serviceWork".equals(command.optString("t"))) {
                    if(serviceResultTrace.enabled && command.optString("label").matches("[a-zA-Z][a-zA-Z0-9_.:-]{0,79}"))
                        android.util.Log.i("PodJSService", "guest label="+command.optString("label")+" ms="+command.optLong("elapsedMs")+" exclusiveMs="+command.optLong("exclusiveMs")+" beginEpochMs="+command.optLong("beginEpochMs")+" endEpochMs="+command.optLong("endEpochMs")+(command.has("units")?" units="+command.optLong("units"):""));
                }
                else if (command.optString("t").startsWith("shell.")) {
                    PodShellProvider.effect(this,command,this::receiveServiceEvent);
                }
                else if (command.optString("t").startsWith("service.")) {
                    if (serviceResultTrace.enabled) {
                        if ("service.request".equals(command.optString("t"))) serviceResultTrace.request(command.optInt("id"),command.optString("method"),command.optJSONObject("args")==null?null:command.optJSONObject("args").optString("traceLabel",null),command.optJSONObject("args")==null?null:command.optJSONObject("args").optString("sql",null));
                        else if ("service.cancel".equals(command.optString("t"))) serviceResultTrace.cancel(command.optInt("id"));
                    }
                    if("service.request".equals(command.optString("t")))slowServiceCallbacks.request(command.optInt("id"),command.optString("method"));
                    else if("service.cancel".equals(command.optString("t")))slowServiceCallbacks.cancel(command.optInt("id"));
                    services.dispatch(command);
                }
                else if ("notification.ack".equals(command.optString("t"))) services.acknowledgeNotification(command.getString("eventId"));
            } catch (Exception error) { android.util.Log.e("PodJS", "Invalid host effect", error); }
    }
    private void pumpServicesWhileSuspended() {
        if (host == 0 || lifecycleState == 0) return;
        hangPhase(MainThreadWatchdog.Phase.SERVICE);
        try {queueServiceTurn(hostLifetime);}
        finally {hangPhase(MainThreadWatchdog.Phase.IDLE);}
    }

    private void setHost(long handle) {
        crownScroll.reset();
        releaseCrownVolume();
        completionQueue.clear();
        effectPump.reset();
        queuedJobTurn=null;queuedServiceTurn=null;serviceRetry=null;effectsPending=false;
        if(hangWatchdog!=null){hangWatchdog.close();hangWatchdog=null;}
        if(rasterPager!=null)rasterPager.reset();
        if(rasterRing!=null){rasterRing.disable();services.layerInput.buffers.clear();}
        if(frameHint!=null)frameHint.close();
        host = handle;activeTouchCount=0;previousFrameOom=false;
        if(handle!=0)services.attachBenchmark(this);
        renderCheckpoint.reset();
        serviceTraceGuestEnabled=false;
        slowServiceCallbacks.clear();guestCallbackLogs=0;
        hostLifetime = handle == 0 ? null : new HostLifetime(handle);
        if(handle!=0){
            final long probe=slowServiceCallbacks.enabled?nativeCreateJsStackProbe(handle):0;
            hangWatchdog=new PodHostWatchdog(serviceHandler,probe==0?null:new PodHostWatchdog.StackSampler(){
                public void request(int phase,long delay){nativeRequestJsStack(probe,phase,delay);}
                public void cancel(){nativeCancelJsStack(probe);}
                public void close(){nativeCloseJsStackProbe(probe);}
            });
            hangWatchdog.state.active(lifecycleState==0);
            nativePostEvent(handle,("{\"t\":\"diagnostic.jsStack\",\"enabled\":"+slowServiceCallbacks.enabled+"}").getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
    }

    private void hangPhase(MainThreadWatchdog.Phase phase){
        if(hangWatchdog==null)return;
        hangWatchdog.state.phase(phase);
        // Background idle has no responsiveness obligation; an executing
        // background service/job/checkpoint still must not disappear silently.
        hangWatchdog.state.active(lifecycleState==0||phase!=MainThreadWatchdog.Phase.IDLE);
    }

    private void scheduleJobContinuation(final HostLifetime owner){
        if(!ownsHost(owner)||queuedJobTurn==owner||(!effectsPending&&!nativeHasPendingJobs(owner.handle)))return;
        queuedJobTurn=owner;
        completionQueue.post(() -> {
            if (!ownsHost(owner) || queuedJobTurn != owner) return;
            queuedJobTurn = null;
            hangPhase(MainThreadWatchdog.Phase.JOBS);
            try {
                int micros = frameWork.remainingMicros();
                if (micros > 0 && nativeHasPendingJobs(owner.handle)) {
                    android.os.Trace.beginSection("PodJS.jobSlice");
                    try {
                        handlePumpStatus(owner, nativePumpJobSlice(owner.handle, micros));
                    } finally {
                        android.os.Trace.endSection();
                    }
                }
                drainSliceEffects();
            } finally {
                hangPhase(MainThreadWatchdog.Phase.IDLE);
                scheduleJobContinuation(owner);
                requestDemandedFrame();
            }
        });
    }

    private void drainSliceEffects() {
        effectsPending = effectPump.drainBefore(lifecycleState == 0, false, frameWork.deadline());
    }

    private void destroyHost() {
        PodShellProvider.detach(this);
        long previous = host;
        setHost(0);
        queuedServiceTurn = null;
        if (previous != 0) nativeDestroy(previous);
    }
    private boolean ownsHost(HostLifetime owner) { return owner != null && hostLifetime == owner; }

    /** Host-only diagnostic schema; CPU wall time includes waits, not display time. */
    static final class RendererTiming {
        static final int HEADER_SIZE=7,FIELD_COUNT=15,MAX_CAPACITY=4096;
        static final int H_VERSION=0,H_FIELDS=1,H_CAPACITY=2,H_COUNT=3,H_DROPPED=4,H_START_NS=5,H_STOP_NS=6;
        static final int SEQUENCE=0,HOST_FRAME=1,RENDERER_FRAME=2,STAGE=3,BEGIN_NS=4,END_NS=5,
            OUTCOME=6,RESULT_CODE=7,TEXTURE_KEY=8,REVISION=9,WIDTH=10,HEIGHT=11,BYTES=12,COUNT=13,FLAGS=14;
        static final int SUCCESS=1,FAILURE=-1;
        static final int HOST_FRAME_STAGE=1,GUEST=2,SNAPSHOT=3,DRAW_LIST=9,DECODE=10,UPLOAD_IMAGES=11,
            UPLOAD_PRIOR_FENCE_WAIT=12,CREATE_TEXTURE=13,STAGING_COPY=14,UPLOAD_RECORD=15,
            UPLOAD_SUBMIT=16,UPLOAD_FENCE_WAIT=17,FRAME_FENCE_WAIT=18,ACQUIRE_IMAGE=19,
            SCENE_RECORD=20,FRAME_SUBMIT=21,PRESENT=22,DESTROY_TEXTURE=23,CACHE_HIT=24,
            UPLOAD_COMMITTED=25,STAGING_CAPACITY=26,CPU_FRAME=27;
    }
    void beginRendererTiming(int capacity) {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Renderer timing requires the main looper");
        if (capacity < 1 || capacity > RendererTiming.MAX_CAPACITY) throw new IllegalArgumentException("Invalid renderer timing capacity");
        HostLifetime owner = hostLifetime;
        if (!ownsHost(owner)) throw new IllegalStateException("Renderer timing requires a live host");
        if (rendererTimingOwner != null) throw new IllegalStateException("Renderer timing already owned");
        if (!nativeBeginRendererTiming(owner.handle, capacity)) throw new IllegalStateException("Renderer timing unavailable or already active");
        rendererTimingOwner = owner;
    }
    long[] endRendererTiming() {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Renderer timing requires the main looper");
        HostLifetime owner = rendererTimingOwner;
        rendererTimingOwner = null;
        if (owner == null) throw new IllegalStateException("Renderer timing is not owned");
        // A destroyed renderer releases its trace. Never use the old native
        // pointer if this View has already acquired a different guest lifetime.
        if (!ownsHost(owner)) throw new IllegalStateException("Renderer timing host lifetime changed");
        // Native detaches/stops the trace before allocating the return array.
        // A failed Java allocation therefore cannot leave recording enabled.
        long[] snapshot = nativeEndRendererTiming(owner.handle);
        if (snapshot == null) throw new IllegalStateException("Renderer timing snapshot unavailable");
        return snapshot;
    }

    // Every completion enters through a new main-looper job. A token identifies
    // the guest lifetime even if the allocator later reuses its native address.
    private final ServiceResultTrace serviceResultTrace;
    private final SlowServiceCallbacks slowServiceCallbacks;
    private int guestCallbackLogs;
    private boolean serviceTraceGuestEnabled;
    private void postHostCompletion(HostLifetime owner, java.util.function.BooleanSupplier completion) {
        postHostCompletion(owner,completion,null);
    }
    private void postHostCompletion(HostLifetime owner, java.util.function.BooleanSupplier completion, ServiceResultTrace.Completion category) {
        postHostCompletion(owner,completion,category,null,false);
    }
    private void postHostCompletion(HostLifetime owner,java.util.function.BooleanSupplier completion,ServiceResultTrace.Completion category,String method,boolean status) {
        if (owner == null) return;
        completionQueue.post(new Runnable() {
            private boolean waitingForRoom;

            @Override public void run() {
                if (!ownsHost(owner)) return;
                hangPhase(MainThreadWatchdog.Phase.SERVICE);
                long began=category==null&&method==null?0:System.nanoTime();
                if(category!=null)android.os.Trace.beginSection("PodJS.serviceCompletion");
                try {
                    if (waitingForRoom) {
                        // Alternate retry and drain turns even if posting a
                        // large reply consumed the previous slice by itself.
                        pumpCompletionSlice(owner);
                        waitingForRoom = false;
                        completionQueue.retryFirst(this);
                        return;
                    }
                    if (completion.getAsBoolean()) {
                        pumpCompletionSlice(owner);
                    } else {
                        waitingForRoom = true;
                        completionQueue.retryFirst(this);
                    }
                } finally {
                    if(category!=null) {
                        android.os.Trace.endSection();
                        String record=serviceResultTrace.finish(category,System.nanoTime()-began);
                        if(record!=null)android.util.Log.i("PodJSService",record);
                    }
                    String slow=slowServiceCallbacks.finish(method,status,System.nanoTime()-began);
                    if(slow!=null)android.util.Log.w("PodJSPerf",slow);
                    hangPhase(MainThreadWatchdog.Phase.IDLE);
                    scheduleJobContinuation(owner);
                    requestDemandedFrame();
                }
            }
        });
    }

    private void pumpCompletionSlice(HostLifetime owner) {
        int micros = frameWork.remainingMicros();
        if (micros == 0 || serviceRetry == owner) {
            queueServiceTurn(owner);
            return;
        }
        android.os.Trace.beginSection("PodJS.serviceSlice");
        try {
            handlePumpStatus(owner, nativePumpServiceSlice(owner.handle, lifecycleState == 0, micros));
            drainSliceEffects();
        } finally {
            android.os.Trace.endSection();
        }
    }

    private void receiveServiceEvent(String event) {
        HostLifetime owner = hostLifetime;
        if (owner == null) return;
        byte[] bytes = event.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        ServiceResultTrace.Completion category=null;
        String callbackMethod=null;boolean callbackStatus=false;
        if(serviceResultTrace.enabled)try {
            JSONObject value=new JSONObject(event);
            String type=value.optString("t");
            if("service.result".equals(type)||"browser.auth.status".equals(type)) {
                callbackStatus="browser.auth.status".equals(type);
                category=serviceResultTrace.completion(value.optInt("id"),!callbackStatus,bytes.length,value.optJSONArray("value")==null?-1:value.optJSONArray("value").length());
                callbackMethod=slowServiceCallbacks.complete(value.optInt("id"),!callbackStatus);
            }
        } catch(Exception ignored) { /* Diagnostics never block delivery. */ }
        else if(slowServiceCallbacks.enabled)try {
            // Bounded header-only parse. Do not build a second full response
            // tree merely to label it; absent/late metadata remains unknown.
            android.util.JsonReader header=new android.util.JsonReader(new java.io.StringReader(event.substring(0,Math.min(1024,event.length()))));
            String type=null;Integer id=null;header.beginObject();
            while(header.hasNext()&&(type==null||id==null)){
                String name=header.nextName();
                if("t".equals(name))type=header.nextString();
                else if("id".equals(name))id=header.nextInt();
                else header.skipValue();
            }
            header.close();
            if(id!=null&&("service.result".equals(type)||"browser.auth.status".equals(type))){
                callbackStatus="browser.auth.status".equals(type);
                callbackMethod=slowServiceCallbacks.complete(id,!callbackStatus);
            }
        }catch(Exception ignored){ /* No additional response scan on this path. */ }
        postHostCompletion(owner, () -> {
            if(serviceResultTrace.enabled&&!serviceTraceGuestEnabled) {
                nativePostEvent(owner.handle,"{\"t\":\"diagnostic.serviceTrace\",\"enabled\":true}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
                serviceTraceGuestEnabled=true;
            }
            // Queue-full is retryable. Leave this completion at the head of
            // the mailbox until native has room, with newer replies behind it.
            return nativePostEvent(owner.handle, bytes) != -2;
        },category,callbackMethod,callbackStatus);
    }
    private void queueServiceTurn(HostLifetime owner) {
        if (!ownsHost(owner) || queuedServiceTurn == owner || serviceRetry == owner) return;
        queuedServiceTurn = owner;
        completionQueue.post(() -> {
            if (!ownsHost(owner) || queuedServiceTurn != owner) return;
            queuedServiceTurn = null;
            hangPhase(MainThreadWatchdog.Phase.SERVICE);
            try {
                pumpCompletionSlice(owner);
            } finally {
                hangPhase(MainThreadWatchdog.Phase.IDLE);
                scheduleJobContinuation(owner);
                requestDemandedFrame();
            }
        });
    }

    private void handlePumpStatus(HostLifetime owner, int status) {
        final int pending = 2, serviceDeferred = -4, guestOutOfMemory = -5;
        if (status == pending) {
            queueServiceTurn(owner);
        } else if (status == serviceDeferred || status == guestOutOfMemory) {
            if (status == guestOutOfMemory) PodProcessMemoryBudget.recoverGuestMemory();
            if (serviceRetry == owner) return;
            serviceRetry = owner;
            serviceHandler.postDelayed(() -> {
                if (serviceRetry != owner) return;
                serviceRetry = null;
                queueServiceTurn(owner);
            }, 250);
        }
    }

    private void pumpCheckpointServices(long handle) {
        if (nativePumpServices(handle) == -5) PodProcessMemoryBudget.recoverGuestMemory();
    }

    public PodRuntimeView(Context context, String targetId) {
        super(context);
        long began = PodStartupTrace.now();
        this.targetId = targetId;
        // Start independent device-font IO while the existing services/window
        // are being created. No UI wait or Surface callback is postponed.
        final Context fontContext=context.getApplicationContext();
        fontPreparation=new java.util.concurrent.FutureTask<>(()->{
            long started=PodStartupTrace.now();PodSystemFonts.ensure(fontContext);
            PodStartupTrace.stage("systemFontPrepare",started);return null;
        });
        Thread fontWorker=new Thread(fontPreparation,"pod-font-prepare");fontWorker.setDaemon(true);fontWorker.start();
        // Default log level is INFO. Only a debuggable host explicitly opted in
        // via log.tag.PodJSService=DEBUG collects/logs completion-turn timings.
        serviceResultTrace = new ServiceResultTrace(
            (context.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0,
            android.util.Log.isLoggable("PodJSService",android.util.Log.DEBUG));
        Boolean stackOverride=null;
        try {
            android.content.pm.ApplicationInfo info=context.getPackageManager().getApplicationInfo(context.getPackageName(),android.content.pm.PackageManager.GET_META_DATA);
            if(info.metaData!=null&&info.metaData.containsKey("dev.podjs.diagnostics.jsStack"))stackOverride=info.metaData.getBoolean("dev.podjs.diagnostics.jsStack");
        }catch(android.content.pm.PackageManager.NameNotFoundException ignored){}
        slowServiceCallbacks=new SlowServiceCallbacks(SlowServiceCallbacks.enabled(
            (context.getApplicationInfo().flags&android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0,
            stackOverride,android.util.Log.isLoggable("PodJSStack",android.util.Log.DEBUG)));
        accessibility = new PodAccessibility(this, (id, hash, action) -> {boolean result=host!=0&&nativeAccessibilityAction(host,id,hash,action);requestFrame();return result;});
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
        long servicesBegan = PodStartupTrace.now();
        services = new PodServices(context, this::receiveServiceEvent);
        frameHint=new PodFrameHint(context);
        rasterRing=new PodRasterRing(this,services.layerInput.buffers);
        rasterPager=new PodRasterPager(new PodRasterPager.Host(){
            public void configure(int current,int previous,int next,int width){if(host!=0)nativeConfigureSlide(host,current,previous,next,width);}
            public void arm(){
                if(host!=0&&!rasterRing.enabled()){
                    android.view.Display display=getDisplay();
                    long period=(long)(1_000_000_000d/(display==null?60d:Math.max(1d,display.getRefreshRate())));
                    nativeArmSlide(host,true,period);
                }
            }
            public boolean begin(){
                if(rasterRing.enabled())return true;
                boolean ready=host!=0&&nativeBeginSlide(host);
                if(traceFrames())android.util.Log.i("PodFramePerf","rasterSlide begin="+ready);
                return ready;
            }
            public boolean hasNativePreview(){return rasterRing.enabled();}
            public void move(int dx){touchGeneration++;services.layerInput.touch(true);if(rasterRing.enabled())rasterRing.move(dx,pointerDownTime);else nativeMoveSlide(host,dx);}
            public void finish(boolean committing){if(!committing||!rasterRing.enabled())end();}
            public void end(){if(rasterRing.enabled())rasterRing.cancelMove();else nativeEndSlide(host);requestFrame();}
            public boolean raw(MotionEvent e){return dispatchGuestTouch(e);}
            public void contact(boolean active){
                rasterContact=active;touchGeneration++;services.layerInput.touch(active);
                if(!active&&host!=0)nativeArmSlide(host,false,0);
            }
            public void result(int owner,int direction,boolean held,float y){
                if(host==0)return;
                if(!held){
                    final long input=pointerDownTime;
                    final HostLifetime lifetime=hostLifetime;
                    rasterRing.turn(direction,input,composited->{
                        if(!ownsHost(lifetime))return;
                        nativePostPageTurn(host,owner,direction,composited,input);
                        requestFrame();
                    });
                    return;
                }
                try{JSONObject value=new JSONObject().put("t","render.slideResult").put("owner",owner)
                    .put("direction",direction).put("held",held).put("y",y);
                    nativePostEvent(host,value.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
                }catch(org.json.JSONException ignored){}
                requestFrame();
            }
        },serviceHandler,android.view.ViewConfiguration.get(context).getScaledTouchSlop());
        services.attachByteBridge(new PodServices.ByteBridge(){
            public byte[] take(int id){return host==0?null:nativeTakeBytes(host,id);}
            public int put(byte[] bytes){return host==0?0:nativePutBytes(host,bytes);}
            public void drop(int id){if(host!=0)nativeDropBytes(host,id);}
        });
        services.attachPaintAwaiter(complete->PodAfterPaint.await(this,serviceHandler,complete));
        services.enableDeviceServiceTrace(serviceResultTrace.enabled);
        if(PodServices.memoryEnabled(context))services.attachMemoryProvider(()->{
            if(host==0)return null;
            try {JSONObject stats=new JSONObject(nativeMemoryStats(host));stats.put("pid",android.os.Process.myPid());stats.put("networkRequests",requests.size());return stats;}
            catch(Exception error){return null;}
        });
        PodStartupTrace.stage("servicesCreate", servicesBegan);
        setSurfaceTextureListener(this);
        setOpaque(false);
        setFocusable(true);
        PodStartupTrace.stage("viewCreate", began);
    }
    public void captureNotificationIntent(android.content.Intent intent) {services.captureNotificationIntent(intent);}
    @Override public android.view.accessibility.AccessibilityNodeProvider getAccessibilityNodeProvider() { return accessibility; }
    @Override public boolean dispatchHoverEvent(MotionEvent event) { return accessibility.hover(event) || super.dispatchHoverEvent(event); }
    public void notificationPermissionResult(int requestCode,int[] results){services.notificationPermissionResult(requestCode,results);}

    @Override protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        detached = false;
        if (!screenCheckpointRegistered) {
            android.content.IntentFilter filter = new android.content.IntentFilter(android.content.Intent.ACTION_SCREEN_OFF);
            if (android.os.Build.VERSION.SDK_INT >= 33) getContext().registerReceiver(screenCheckpoint, filter, Context.RECEIVER_NOT_EXPORTED);
            else getContext().registerReceiver(screenCheckpoint, filter);
            screenCheckpointRegistered = true;
        }
        if (getParent() instanceof ViewGroup) {
            services.attachVideo((ViewGroup) getParent(), this);
            services.attachMediaSurfaces((ViewGroup)getParent(),new PodMediaSurfaceServices.TextureSink(){
                public int write(int handle,int[] pixels,int width,int height,boolean linear){int result=host==0?-1:nativeMediaTexture(host,handle,pixels,width,height,linear);requestFrame();return result;}
                public void free(int handle){if(host!=0)nativeFreeMediaTexture(host,handle);}
            });
            services.attachInlineText((ViewGroup)getParent());
        }
    }
    @Override protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(visibility);
        if (visibility != VISIBLE) services.pauseVideoForLifecycle();
    }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int width, int height) {
        if (host != 0) {
            Surface surface = new Surface(texture);
            try {
                nativeResize(host, surface, width, height);
                nativeTheme(host, currentTheme());
                nativeLifecycle(host, lifecycleState);
                pumpServicesWhileSuspended();
            } finally { surface.release(); }
            return;
        }
        surfaceBegan = android.os.SystemClock.elapsedRealtime();
        firstFrameLogged = false;
        android.util.Log.i("PodJSPerf", "startup stage=surfaceReady viewToSurfaceMs="
            + (surfaceBegan - viewBegan));
        File data = PodTakeover.dataRoot(getContext());
        if (!data.exists() && !data.mkdirs()) throw new IllegalStateException("PodJS data directory");
        final Surface bootSurface = new Surface(texture);
        final int generation = ++bootGeneration;
        final AssetManager assets = getContext().getAssets();
        final boolean round = getResources().getConfiguration().isScreenRound();
        final float systemDensity = getResources().getDisplayMetrics().density;
        final float density = PodDisplay.density(round, width, systemDensity);
        services.setViewportDensity(density, width, height, round);
        Context inputContext = getContext();
        if (density != systemDensity) {
            Configuration override = new Configuration();
            override.densityDpi = Math.round(density * 160);
            inputContext = inputContext.createConfigurationContext(override);
        }
        final android.view.ViewConfiguration inputConfig = android.view.ViewConfiguration.get(inputContext);
        final int touchSlop = inputConfig.getScaledTouchSlop();
        final int minFling = inputConfig.getScaledMinimumFlingVelocity();
        final int maxFling = inputConfig.getScaledMaximumFlingVelocity();
        final String dataPath = data.getAbsolutePath();
        final long queued = PodStartupTrace.now();
        try {
            boot.execute(() -> {
                PodStartupTrace.stage("bootQueueWait", queued);
                long candidate = 0;
                Throwable failure = null;
                try {
                    // Font XML/mapping and Vulkan/runtime creation do not share
                    // resources. Join before any package can install font slots.
                    long createBegan = PodStartupTrace.now();
                    candidate = nativeCreate(bootSurface, targetId, width, height, density, round, touchSlop, minFling, maxFling, dataPath);
                    if (candidate == 0) throw new IllegalStateException("PodJS native host creation failed");
                    PodStartupTrace.stage("nativeCreate", createBegan);
                    try {fontPreparation.get();}
                    catch(InterruptedException interrupted){Thread.currentThread().interrupt();throw new IllegalStateException("Font preparation interrupted",interrupted);}
                    catch(java.util.concurrent.ExecutionException invalid){throw new IllegalStateException("Font preparation failed",invalid.getCause());}
                    long assetsBegan = PodStartupTrace.now();
                    nativeBootAssets(candidate, assets);
                    PodStartupTrace.stage("nativeBootAssets", assetsBegan);
                } catch (RuntimeException | Error error) {
                    failure = error;
                } finally {
                    bootSurface.release();
                }
                final long booted = candidate;
                final Throwable bootFailure = failure;
                final long posted = PodStartupTrace.now();
                serviceHandler.post(() -> finishBoot(booted, generation, bootFailure, texture, width, height, posted));
            });
        } catch (RuntimeException | Error error) {
            bootSurface.release();
            if (error instanceof Error) throw (Error) error;
            throw new IllegalStateException("PodJS boot failed", error);
        }
    }

    private void finishBoot(long candidate, int generation, Throwable failure,
            SurfaceTexture bootTexture, int bootWidth, int bootHeight, long posted) {
        PodStartupTrace.stage("finishBootQueueWait", posted);
        long began = PodStartupTrace.now();
        if (detached || generation != bootGeneration || !isAvailable()) {
            if (candidate != 0) nativeDestroy(candidate);
            return;
        }
        if (candidate == 0) {
            android.util.Log.e("PodJS", "Background boot failed before native host creation", failure);
            if (failure instanceof Error) throw (Error)failure;
            throw new IllegalStateException("PodJS boot failed", failure);
        }
        if (failure != null) {
            nativeDestroy(candidate);
            android.util.Log.e("PodJS", "Background boot failed", failure);
            throw new IllegalStateException("PodJS boot failed", failure);
        }
        SurfaceTexture texture = getSurfaceTexture();
        int width = getWidth(), height = getHeight();
        // Insets can change the first layout while the guest is booting.
        if (texture != null && width > 0 && height > 0
                && (width != bootWidth || height != bootHeight)) {
            nativeDestroy(candidate);
            onSurfaceTextureAvailable(texture, width, height);
            return;
        }
        setHost(candidate);
        startMemoryTrace(hostLifetime);
        services.resumeModalState();
        accessibilityEnabled = false;
        long resizeBegan = PodStartupTrace.now();
        boolean resize = texture != null && getWidth() > 0 && getHeight() > 0
            && BootSurface.needsResize(bootTexture, bootWidth, bootHeight,
                texture, getWidth(), getHeight(), nativeRendererReady(host));
        if (resize) {
            Surface surface = new Surface(texture);
            try { nativeResize(host, surface, getWidth(), getHeight()); }
            finally { surface.release(); }
        }
        android.util.Log.i("PodJSPerf", "startup stage=finishBootResize resize=" + resize
            + " elapsedMs=" + PodStartupTrace.ms(PodStartupTrace.now() - resizeBegan));
        long backgroundBegan = PodStartupTrace.now();
        services.approveInstalledBackground(targetId);
        services.approveInstalledSync(targetId);
        PodStartupTrace.stage("backgroundEnqueue", backgroundBegan);
        if(companionSettingsRequested) {companionSettingsRequested=false;showCompanionSettings();}
        long themeBegan = PodStartupTrace.now();
        nativeTheme(host, currentTheme());
        nativeLifecycle(host, lifecycleState);
        PodStartupTrace.stage("themeLifecycle", themeBegan);
        // The worker prepared and presented frame zero, including its first
        // mapped font uploads. Continue guest/service turns on the main loop.
        long pumpBegan = PodStartupTrace.now();
        queueServiceTurn(hostLifetime);
        PodStartupTrace.stage("firstServiceResults", pumpBegan);
        Choreographer.getInstance().removeFrameCallback(frameCallback);frameScheduled=false;
        if (active) requestFrame();
        PodStartupTrace.stage("finishBoot", began);
    }

    /** Explicit trace opt-in only; normal debug installs have no periodic heap walk. */
    private void startMemoryTrace(final HostLifetime owner) {
        final MemoryTraceScheduler trace = new MemoryTraceScheduler(PodServices.memoryTraceEnabled(getContext()));
        trace.schedule(serviceHandler::postDelayed, new Runnable(){
            @Override public void run(){
                if(owner!=hostLifetime||detached)return;
                try {services.collectMemoryStats(value->{
                    if(owner==hostLifetime&&!detached) {
                        if(value!=null)android.util.Log.i("PodJSMem",value.toString());
                        // Schedule after delivery so a busy text worker cannot
                        // accumulate samples or starve paragraph/raster jobs.
                        trace.schedule(serviceHandler::postDelayed,this);
                    }
                });}catch(RuntimeException unavailable){
                    android.util.Log.w("PodJSMem","sample unavailable");
                    if(owner==hostLifetime&&!detached)trace.schedule(serviceHandler::postDelayed,this);
                }
            }
        });
    }

    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) {
        crownScroll.clear();
        layerNeedsRefresh = false;
        bootGeneration++;
        if (host != 0) nativeDetachSurface(host);
        return true;
    }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture t, int w, int h) {
        Surface surface = new Surface(t);
        try { if (host != 0) nativeResize(host, surface, w, h);requestFrame(); } finally { surface.release(); }
    }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture texture) {
        final long callbackAtMs=android.os.SystemClock.elapsedRealtime();
        if (touchGeneration != 0 && activeTouchCount == 0 && !rasterContact && lifecycleState == 0) {
            layerNeedsRefresh = true;
            refreshSettledLayer();
        }
        renderCheckpoint.textureUpdated(this,texture);
        if (traceFrames()) {
            android.util.Log.i("PodFramePerf", "texture producerNs=" + texture.getTimestamp()
                    + " observedNs=" + System.nanoTime());
        }
        if(host!=0&&nativeHasContent(host)){
            PodSplash splash=PodSplash.of(getContext());if(splash!=null&&splash.keeping())splash.texturePresented();
        }
        if (!firstTextureLogged) {
            firstTextureLogged = true;
            PodFirstTextureTrace.record(callbackAtMs,surfaceBegan,viewBegan,PodSystemFontFallback::prewarm);
            PodActiveValidationAndroid.afterFirstFrame(getContext());
            if (getContext() instanceof android.app.Activity) {
                ((android.app.Activity)getContext()).getWindow().setBackgroundDrawable(
                    new android.graphics.drawable.ColorDrawable(android.graphics.Color.BLACK));
            }
            long afterWorkMs=android.os.SystemClock.elapsedRealtime();
            android.util.Log.i("PodJSPerf","firstTextureAfterWork surfaceToAfterWorkMs="+(afterWorkMs-surfaceBegan)
                +" callbackWorkMs="+(afterWorkMs-callbackAtMs));

        }
    }

    @Override protected void onDetachedFromWindow() {
        layerNeedsRefresh = false;
        updateDisplayPriority(false);
        touchReleasePolicy.reset();
        PodSystemFontFallback.cancelWarm();
        if (screenCheckpointRegistered) {
            getContext().unregisterReceiver(screenCheckpoint);
            screenCheckpointRegistered = false;
        }
        detached = true;
        bootGeneration++;
        Choreographer.getInstance().removeFrameCallback(frameCallback);frameScheduled=false;
        accessibility.clear();
        destroyHost();
        for (HttpURLConnection connection : requests.values()) connection.disconnect();
        requests.clear();
        network.shutdownNow();
        boot.shutdown();
        rasterRing.close();
        services.close();
        serviceResultTrace.clear();
        super.onDetachedFromWindow();
    }

    private String currentTheme() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES ? "dark" : "light";
    }
    @Override protected void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (host != 0) {
            nativeTheme(host, currentTheme());
            nativeLifecycle(host, lifecycleState);
            pumpServicesWhileSuspended();
        }
    }

    private long pointerDownTime;
    private int tracedInputs, tracedMoves;
    private int inputReceipt, inputMoves, inputLogs, inputFrameLogs, inputFrameReceipt;
    private final PodTouchReleasePolicy touchReleasePolicy=new PodTouchReleasePolicy();
    // View callbacks run serially on the UI thread. JNI copies only the live
    // prefix synchronously, including the final position before an UP.
    private static final int MAX_TOUCHES = 8; // PODJS_MAX_TOUCHES
    private final int[] touchIds = new int[MAX_TOUCHES];
    private final float[] touchXY = new float[MAX_TOUCHES * 2];
    @Override public boolean onTouchEvent(MotionEvent event) {
        if(android.util.Log.isLoggable("PodInput",android.util.Log.DEBUG)){
            int action=event.getActionMasked();if(action==MotionEvent.ACTION_DOWN)inputMoves=0;else if(action==MotionEvent.ACTION_MOVE)inputMoves=Math.min(1000000,inputMoves+1);
            if(action!=MotionEvent.ACTION_MOVE){inputReceipt++;if(inputLogs++<512)android.util.Log.i("PodInput","runtime action="+action+" event_ms="+event.getEventTime()+" received_ms="+android.os.SystemClock.uptimeMillis()+" epoch_ms="+System.currentTimeMillis()+" moves="+inputMoves+" active="+(active?1:0)+" frames="+idleFramePasses+" receipt="+inputReceipt);}
        }
        if(serviceResultTrace.enabled){
            if(event.getActionMasked()==MotionEvent.ACTION_DOWN)tracedMoves=0;
            else if(event.getActionMasked()==MotionEvent.ACTION_MOVE)tracedMoves=Math.min(1000000,tracedMoves+1);
        }
        if (serviceResultTrace.enabled && event.getActionMasked() != MotionEvent.ACTION_MOVE && tracedInputs++ < 128) {
            android.util.Log.i("PodJSService", "input action=" + event.getActionMasked()
                + " eventMs=" + event.getEventTime() + " receivedMs=" + android.os.SystemClock.uptimeMillis()
                + " epochMs=" + System.currentTimeMillis() + " moves=" + tracedMoves);
        }
        if (host == 0) return false;
        PodProcessMemoryBudget.noteInteraction();
        int action=event.getActionMasked();
        if(action==MotionEvent.ACTION_DOWN){pointerDownTime=event.getDownTime();setWarmInput(rasterPager.configured());}
        else if(action==MotionEvent.ACTION_UP||action==MotionEvent.ACTION_CANCEL)setWarmInput(false);
        if(rasterPager.take(event)){
            if(event.getActionMasked()==MotionEvent.ACTION_DOWN)requestUnbufferedDispatch(event);
            return true;
        }
        return dispatchGuestTouch(event);
    }
    private boolean dispatchGuestTouch(MotionEvent event) {
        services.videoPagerInput(event);
        if (event.getActionMasked() == MotionEvent.ACTION_CANCEL) {
            nativePostEvent(host, "{\"t\":\"touchCancel\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
        int count = Math.min(event.getPointerCount(), MAX_TOUCHES);
        boolean terminalMove=touchReleasePolicy.observe(event.getActionMasked(),event.getPointerCount(),count>0?event.getPointerId(0):-1,
                count>0?event.getX(0):0,count>0?event.getY(0):0,android.view.ViewConfiguration.get(getContext()).getScaledTouchSlop());
        int[] ids = touchIds;
        float[] xy = touchXY;
        if (terminalMove || event.getActionMasked() != MotionEvent.ACTION_UP && event.getActionMasked() != MotionEvent.ACTION_CANCEL) {
            for (int i = 0; i < count; i++) {
                ids[i] = event.getPointerId(i);
                xy[i * 2] = event.getX(i);
                xy[i * 2 + 1] = event.getY(i);
            }
        }
        // DOWN injection can block longer than an adb swipe's duration, leaving
        // only DOWN/UP. Keep the actual endpoint; the queue preserves both edges.
        if(terminalMove)nativeInput(host,ids,xy,count);
        if(event.getActionMasked()==MotionEvent.ACTION_UP||event.getActionMasked()==MotionEvent.ACTION_CANCEL)count=0;
        services.layerInput.touch(count!=0);
        touchGeneration++;activeTouchCount=count;nativeInput(host, ids, xy, count);requestFrame();
        return true;
    }

    private static final float DEGREES_PER_SCROLL_UNIT = 15f;
    private static final float ANDROID_MOUSE_WHEEL_SCALE = 1f / 48f;

    /** OPPO/OPlus watches provide the native interactive rightward dismiss. */
    public static boolean requestPlatformSwipeDismiss(android.app.Activity activity) {
        if (!isOppoWatch(activity)) return false;
        try {
            return activity.requestWindowFeature(Window.FEATURE_SWIPE_TO_DISMISS);
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    static boolean isOppoWatch(Context context) {
        if (!context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_WATCH)) return false;
        return isOppoMarker(android.os.Build.MANUFACTURER)
            || isOppoMarker(android.os.Build.BRAND)
            || isOppoMarker(android.os.Build.PRODUCT)
            || isOppoMarker(android.os.Build.DEVICE)
            || isOppoMarker(android.os.Build.MODEL)
            || isOppoMarker(android.os.Build.FINGERPRINT);
    }

    static boolean isOppoMarker(String value) {
        return value != null && (value.toLowerCase(java.util.Locale.ROOT).contains("oppo")
            || value.toLowerCase(java.util.Locale.ROOT).contains("oplus"));
    }

    /** Translate physical crowns and simulated mouse wheels to the watch axis ABI. */
    static float rawScrollDelta(MotionEvent event) {
        if (event.getAction() != MotionEvent.ACTION_SCROLL) return Float.NaN;
        float vertical = event.getAxisValue(MotionEvent.AXIS_VSCROLL);
        if (vertical == 0f) vertical = event.getAxisValue(MotionEvent.AXIS_SCROLL);
        return vertical == 0f || !Float.isFinite(vertical) ? Float.NaN : vertical;
    }

    static float scrollDegrees(MotionEvent event) {
        float vertical = rawScrollDelta(event);
        if (Float.isNaN(vertical)) return Float.NaN;
        float scale = event.isFromSource(InputDevice.SOURCE_MOUSE)
            ? ANDROID_MOUSE_WHEEL_SCALE
            : 1f;
        // PodJS RelativeAxis follows the browser/dev host contract: downward
        // motion is positive. Android scroll axes are positive upward, so invert at the boundary.
        return -vertical * DEGREES_PER_SCROLL_UNIT * scale;
    }

    public boolean handleScrollMotion(MotionEvent event) {
        if (services.handleInlineCrownScroll(event)) {
            PodProcessMemoryBudget.noteInteraction();
            return true;
        }
        float degrees = scrollDegrees(event);
        if (Float.isNaN(degrees)) return false;
        if (host == 0 || lifecycleState != 0 || !hasWindowFocus()) return false;
        if (crownVolume != null && crownVolume.scroll(event, degrees)) return true;
        // Raw event timestamps and sources must remain intact for physical volume policies.
        // Only skip serialization when the guest explicitly requests normalized input alone.
        if (!crownScroll.axisOnly()) {
            String eventJson = "{\"t\":\"input.scroll\",\"vertical\":" + rawScrollDelta(event)
                    + ",\"uptimeMs\":" + event.getEventTime() + ",\"source\":" + event.getSource() + "}";
            nativePostEvent(host, eventJson.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            requestFrame();
        }
        boolean leading = event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER)
                && crownScroll.beginTurn(event.getEventTime());
        addRotaryDegrees(degrees, leading);
        return true;
    }

    @Override public boolean onGenericMotionEvent(MotionEvent event) {
        if (handleScrollMotion(event)) return true;
        return super.onGenericMotionEvent(event);
    }

    private void handleNetwork(String line) {
        try {
            JSONObject command = new JSONObject(line);
            int handle = command.getInt("handle");
            if ("cancel".equals(command.getString("t"))) {
                HttpURLConnection connection = requests.remove(handle);
                if (connection != null) connection.disconnect();
                return;
            }
            HostLifetime owner = hostLifetime;
            if (owner != null) network.execute(() -> executeRequest(owner, handle, command));
        } catch (Exception error) {
            throw new IllegalStateException("Invalid PodJS network command", error);
        }
    }

    private void executeRequest(HostLifetime owner, int handle, JSONObject command) {
        HttpURLConnection connection = null;
        try {
            if (!ownsHost(owner)) return;
            connection = (HttpURLConnection) new URL(command.getString("url")).openConnection();
            requests.put(handle, connection);
            if (!ownsHost(owner)) return;
            connection.setRequestMethod(command.getString("method"));
            int timeout = command.getInt("timeoutMs");
            connection.setConnectTimeout(timeout); connection.setReadTimeout(timeout);
            JSONObject headers = command.getJSONObject("headers");
            for (Iterator<String> it = headers.keys(); it.hasNext();) { String key = it.next(); connection.setRequestProperty(key, headers.getString(key)); }
            byte[] requestBody = Base64.decode(command.getString("bodyBase64"), Base64.DEFAULT);
            if (requestBody.length > 0) { connection.setDoOutput(true); connection.getOutputStream().write(requestBody); }
            int status = connection.getResponseCode();
            InputStream input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            int limit = command.getInt("maxBytes");
            ByteArrayOutputStream output = new ByteArrayOutputStream(); byte[] chunk = new byte[8192]; int total = 0, count;
            while (input != null && (count = input.read(chunk)) >= 0) { total += count; if (total > limit) throw new IOException("response_too_large"); output.write(chunk, 0, count); }
            JSONObject responseHeaders = new JSONObject();
            for (Map.Entry<String, java.util.List<String>> entry : connection.getHeaderFields().entrySet()) if (entry.getKey() != null && !entry.getValue().isEmpty()) responseHeaders.put(entry.getKey(), entry.getValue().get(0));
            byte[] body = output.toByteArray(); String finalUrl = connection.getURL().toString(); String encodedHeaders = responseHeaders.toString();
            postHostCompletion(owner, () -> {
                nativeCompleteHttp(owner.handle, handle, status, finalUrl, encodedHeaders, body);
                return true;
            });
        } catch (Exception error) {
            String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            postHostCompletion(owner, () -> {
                nativeFailHttp(owner.handle, handle, "network_error", message);
                return true;
            });
        } finally {
            if (connection != null) { requests.remove(handle, connection); connection.disconnect(); }
        }
    }

    /** Wear OS sends fractional scroll units; only integral millidegrees cross the ABI. */
    public void addRotaryDegrees(float degrees) {
        addRotaryDegrees(degrees, false);
    }

    private void addRotaryDegrees(float degrees, boolean leading) {
        if (host != 0 && lifecycleState == 0 && crownScroll.add(degrees)) {
            PodProcessMemoryBudget.noteInteraction();
            // Input dispatch already owns the UI thread. Submit the first
            // guest snapshot now so TextureView can latch it at the upcoming
            // traversal. Never compete with a touch, pager or queued frame.
            if (leading && active && !detached && !interactiveFrameWork()
                    && !rasterPager.active() && canScheduleFrameWork()
                    && Looper.myLooper() == Looper.getMainLooper()) {
                frameCallback.doFrame(0L);
            } else {
                requestFrame();
            }
        }
    }

    @Override public void onWindowFocusChanged(boolean focused) {super.onWindowFocusChanged(focused);if(!focused && crownScroll != null)crownScroll.clear();if(!focused&&rasterPager!=null){rasterPager.cancel();setWarmInput(false);}updateDisplayPriority(focused&&active&&warmedDisplay);if(services!=null)services.acousticFocus(focused);}

    public void setLifecycle(int state) {
        if(state!=0){touchReleasePolicy.reset();releaseCrownVolume();crownScroll.clear();}
        lifecycleState=state;
        hangPhase(MainThreadWatchdog.Phase.LIFECYCLE);
        try {
        services.acousticLifecycle(state);
        services.screenLifecycle(state==0);
        if(state!=0)services.pauseVideoForLifecycle();
        if(state!=0)companionSettingsRequested=false;
        if(state!=0 && companionSettings!=null) {companionSettings.close();companionSettings=null;}
        services.syncForeground(state==0);
        if(state!=0){setWarmInput(false);rasterPager.cancel();services.layerInput.touch(false);}
        if (state != 0) layerNeedsRefresh = false;
        active = state != 2;
        updateDisplayPriority(state==0&&warmedDisplay&&hasWindowFocus());
        if (host != 0) nativeLifecycle(host, state);
        pumpServicesWhileSuspended();
        Choreographer.getInstance().removeFrameCallback(frameCallback);frameScheduled=false;
        if (active) requestFrame();
        }finally {hangPhase(MainThreadWatchdog.Phase.IDLE);}
    }
    /** Native host UI only; pairing approval is a separate prerequisite. */
    public void connectCompanion(String peer,java.net.InetSocketAddress address,boolean listen,PodSyncHostConnection.Listener listener) {
        services.connectSync(peer,address,listen,listener);
    }
    public static final String ACTION_COMPANION_SETTINGS="dev.podjs.action.COMPANION_SETTINGS";
    /** Native host only: caller obtains radio permissions and explicit device selection.
     * A null device is allowed only when listening; radio identity never grants pairing. */
    public void connectCompanionBle(String peer,android.bluetooth.BluetoothDevice selected,boolean listen,PodSyncHostConnection.Listener listener) {
        services.connectSyncBle(peer,selected,listen,listener);
    }
    private PodSyncSettingsDialog companionSettings;
    private boolean companionSettingsRequested;
    public void showCompanionSettings() {
        if(host==0){companionSettingsRequested=true;return;}
        if(companionSettings!=null)companionSettings.close();
        companionSettings=new PodSyncSettingsDialog(getContext(),services);companionSettings.show();
    }
    public boolean sendBack() { boolean handled=host!=0&&nativeBack(host);requestFrame();return handled; }
    public void restoreModalState(String saved,String retained) { services.restoreModalState(saved,retained); }
    public String savedModalState() { flushActivityState(); return services.savedModalState(); }
    public String retainedModalState() { flushActivityState(); return services.retainedModalState(); }
    public void restoreActivityState(String saved, String retained) { services.activityState.restore(saved, retained); }
    // Android's save-state/screen-off contract must copy the final state before
    // returning; these explicit durability barriers cannot leave state writes
    // in a later host turn. Ordinary completion/frame effects remain bounded.
    private void flushActivityState() {
        if(host==0)return;
        hangPhase(MainThreadWatchdog.Phase.LIFECYCLE);
        try {pumpCheckpointServices(host);drainHostEffects(false,true);}
        finally {hangPhase(MainThreadWatchdog.Phase.IDLE);}
    }
    public String savedActivityState() { flushActivityState(); return services.activityState.saved(); }
    public String retainedActivityState() { flushActivityState(); return services.activityState.retained(); }
    public boolean canNavigateBack() { return host != 0 && nativeCanGoBack(host); }
    /** Independent from system back: consent screens can allow root back while
     * preventing the platform or host from recognizing a dismissing swipe. */
    public boolean canSwipeDismiss() { return rootSwipeEnabled && !canNavigateBack(); }
    @Override public boolean canScrollHorizontally(int direction) {
        // Platform SwipeDismissLayout checks whether its child owns horizontal
        // movement. Keep internal navigation and explicit swipe locks in-app.
        return !canSwipeDismiss() || super.canScrollHorizontally(direction);
    }

    private static native String nativeMemoryStats(long host);
    private static native byte[] nativeTakeBytes(long host,int id);
    private static native int nativePutBytes(long host,byte[] bytes);
    private static native void nativeDropBytes(long host,int id);
    private static native int nativePostEvent(long host, byte[] event);
    private static native void nativeAccessibilityEnabled(long host, boolean enabled);
    private static native byte[] nativeAccessibilitySnapshot(long host, long[] metadata);
    private static native boolean nativeAccessibilityAction(long host, int id, long hash, int action);
    private static native void nativeNavigationState(long host, boolean canGoBack);
    private static native boolean nativeCanGoBack(long host);
    private static native void nativeBootAssets(long host, AssetManager assets);
    private static native long nativeCreate(Surface surface, String target, int width, int height, float density, boolean round, int touchSlop, int minFling, int maxFling, String dataDir);
    private static native String nativeProbeGlyphCache(long host,byte[] text,int slot);
    // Called only by an explicit host diagnostic on the service handler.
    void probeGlyphCache(String text,int slot,java.util.function.Consumer<String> result) {
        serviceHandler.post(()->result.accept(host==0?null:nativeProbeGlyphCache(host,text.getBytes(java.nio.charset.StandardCharsets.UTF_8),slot)));
    }
    private static native void nativeBoot(long host, byte[] pak, byte[] js, byte[] manifest);
    private static native boolean nativeRendererReady(long host);
    private static native void nativeResize(long host, Surface surface, int width, int height);
    private static native void nativeDetachSurface(long host);
    private static native void nativeConfigureSlide(long host,int current,int previous,int next,int width);
    private static native void nativePostPageTurn(long host,int owner,int direction,boolean composited,long input);
    private static native void nativeSetWarmInput(long host,boolean active);
    private static native void nativeArmSlide(long host,boolean active,long periodNanos);
    private static native boolean nativeBeginSlide(long host);
    private static native void nativeMoveSlide(long host,int dx);
    private static native void nativeEndSlide(long host);
    private static native void nativeInput(long host, int[] ids, float[] xy, int count);
    private static native int nativePumpServices(long host);
    private static native int nativePumpServiceSlice(long host, boolean resultsOnly, int micros);
    private static native int nativePumpJobSlice(long host, int micros);
    private static native boolean nativeHasPendingJobs(long host);
    private static native boolean nativeHasContent(long host);
    private static native void nativeRenderCheckpoint(long host,long sequence);
    private static native boolean nativeFrame(long host, long frameTimeNanos, boolean trace, int rotaryMilliDegrees);
    private static native boolean nativeNeedsPreparation(long host);
    private static native void nativePrepareFrame(long host,long deadlineNs);
    private static native boolean nativeNeedsFrame(long host);
    private static native boolean nativeBeginRendererTiming(long host,int capacity);
    private static native long[] nativeEndRendererTiming(long host);
    private static native int nativeMediaTexture(long host,int handle,int[] argb,int width,int height,boolean linear);
    private static native void nativeFreeMediaTexture(long host,int handle);
    private static native String nativePollEffect(long host);
    private static native String nativePollNet(long host);
    private static native void nativeCompleteHttp(long host, int handle, int status, String url, String headers, byte[] body);
    private static native void nativeFailHttp(long host, int handle, String code, String message);
    private static native void nativeLifecycle(long host, int state);
    private static native void nativeTheme(long host, String theme);
    private static native boolean nativeBack(long host);
    private static native void nativeWarmTextures(long host,int[] handles);
    private static native long nativeCreateJsStackProbe(long host);
    private static native void nativeRequestJsStack(long probe,int phase,long delayMs);
    private static native void nativeCancelJsStack(long probe);
    private static native void nativeCloseJsStackProbe(long probe);
    private static native void nativeDestroy(long host);
}
