package dev.podjs.runtime;

import android.content.ComponentCallbacks2;
import android.content.Context;
import android.content.res.Configuration;
import android.os.Handler;
import android.os.Looper;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/** Process owner, including foreground views and headless jobs. No account data. */
public final class PodProcessMemoryBudget implements ComponentCallbacks2 {
    public static final int IMAGE=1, GRAPHICS=2, MEDIA=3, SCRATCH=4, TEXT=5;
    private static volatile PodProcessMemoryBudget instance;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final CopyOnWriteArrayList<java.util.function.IntConsumer> listeners=new CopyOnWriteArrayList<>();
    private static final long INPUT_SETTLE_MS = 600;
    private static final long MAX_SAMPLE_DEFERRAL_MS = 1500;
    private static final long PRESSURE_SAMPLE_MS = 750;
    private static final long HEALTHY_SAMPLE_MS = 5000;
    private static volatile long lastInteractionMs = -1;
    private final long limit;
    private final boolean oww242Graphics;
    private static final long OWW242_OPTIONAL_MEDIA_HEADROOM=12L*1024*1024;
    private final PodProcessMemoryReader memory;
    private volatile long pss;
    private volatile int lastLevel;
    private final AtomicLong trimEpoch = new AtomicLong();
    private volatile long recoveredTrimEpoch;
    private long notifiedTrimEpoch;
    private long lastPressure,lastPurge,lastGuestOom;
    private long sampleDeferredSinceMs = -1;
    private final ScheduledExecutorService sampler;
    // Accessed only by the single sampler executor.
    private ScheduledFuture<?> nextSample;
    PodProcessMemoryBudget(long bytes, boolean oww242Graphics, PodProcessMemoryReader memory,
            ScheduledExecutorService sampler) {
        limit=bytes;
        this.oww242Graphics=oww242Graphics;
        this.memory=memory;
        this.sampler=sampler;
    }
    public static synchronized void install(Context context) {
        if(instance!=null)return;
        System.loadLibrary("podjs_android");
        long bytes=0;
        try(java.io.InputStream input=context.getAssets().open("pod.manifest.json")) {
            java.io.ByteArrayOutputStream buffer=new java.io.ByteArrayOutputStream();
            byte[] chunk=new byte[4096];int count;
            while(buffer.size()<=128*1024&&(count=input.read(chunk))!=-1)buffer.write(chunk,0,count);
            byte[] raw=buffer.toByteArray();
            if(raw.length>128*1024)throw new IllegalArgumentException("Package manifest too large");
            JSONObject manifest=new JSONObject(new String(raw,java.nio.charset.StandardCharsets.UTF_8));
            if(manifest.has("memoryBudgetBytes")) {
                Object value=manifest.get("memoryBudgetBytes");
                if(!(value instanceof Number)||((Number)value).doubleValue()!=((Number)value).longValue())throw new IllegalArgumentException("Invalid memory budget");
                bytes=((Number)value).longValue();
                if(bytes<32_000_000L||bytes>2_048_000_000L)throw new IllegalArgumentException("Invalid memory budget");
            }
        } catch(java.io.FileNotFoundException missing) { /* Legacy embedding without package assets. */ }
          catch(java.io.IOException missing) {throw new IllegalStateException("Cannot read memory budget",missing);}
          catch(org.json.JSONException invalid) {throw new IllegalArgumentException("Invalid package memory budget",invalid);}
        Context appContext=context.getApplicationContext();
        ScheduledExecutorService sampler=bytes==0?null:Executors.newSingleThreadScheduledExecutor(r->{
            Thread thread=new Thread(() -> {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                r.run();
            },"PodMemoryBudget");
            thread.setDaemon(true);
            return thread;
        });
        nativeConfigure(bytes);
        PodProcessMemoryBudget budget=new PodProcessMemoryBudget(bytes,
                bytes>0&&"OWW242".equals(android.os.Build.DEVICE),PodProcessMemoryReader.get(appContext),sampler);
        instance=budget;
        if(bytes>0){
            appContext.registerComponentCallbacks(budget);
            sampler.execute(budget::sampleLoop);
            PodMediaMemoryAccounting.install();
        }
    }
    public static long limit(){PodProcessMemoryBudget b=instance;return b==null?0:b.limit;}
    public static Runnable observe(java.util.function.IntConsumer listener) {
        PodProcessMemoryBudget b=instance;if(b==null||b.limit==0)return ()->{};
        b.listeners.add(listener);return ()->b.listeners.remove(listener);
    }
    /** Called after the guest turn has unwound, with the current player still owned. */
    static void recoverGuestMemory() {
        PodProcessMemoryBudget budget=instance;
        if(budget!=null)budget.pressure(3,true);
    }
    private void pressure(int level,boolean guestOom) {
        main.post(() -> publishPressure(level, guestOom, false));
    }

    private void publishPressure(int level, boolean guestOom, boolean systemTrim) {
        long now=android.os.SystemClock.elapsedRealtime();
        if(guestOom){
            if(lastGuestOom!=0&&now-lastGuestOom<2000)return;
            lastGuestOom=now;
            android.util.Log.w("PodMemoryBudget","guest allocator exhausted; reclaim and resume");
        }else if(!systemTrim&&level==lastLevel&&now-lastPressure<2000)return;
        lastPressure=now;
        lastLevel=level;
        for(java.util.function.IntConsumer listener:listeners){
            try{listener.accept(level);}
            catch(RuntimeException unavailable){android.util.Log.w("PodMemoryBudget","trimCallbackUnavailable");}
        }
    }

    private boolean systemTrimPending() {
        return trimEpoch.get() != recoveredTrimEpoch;
    }

    static boolean systemUnderPressure() {
        PodProcessMemoryBudget budget=instance;
        return budget!=null&&budget.systemTrimPending();
    }

    private void systemMemoryPressure() {
        // Close admission before notifying listeners, even for a callback
        // forwarded from a thread other than Android's main thread.
        long epoch=trimEpoch.incrementAndGet();
        if (Looper.myLooper() == main.getLooper()) deliverSystemTrim(epoch);
        else main.post(() -> deliverSystemTrim(epoch));
    }

    private void deliverSystemTrim(long epoch) {
        notifiedTrimEpoch=Math.max(notifiedTrimEpoch,epoch);
        HostWorkPriority.DEVICE.cancelQueuedBackground();
        publishPressure(3, false, true);
        if (sampler != null) sampler.execute(() -> {
            if (nextSample != null && nextSample.getDelay(TimeUnit.MILLISECONDS) > PRESSURE_SAMPLE_MS) {
                nextSample.cancel(false);
                nextSample = sampler.schedule(this::sampleLoop, PRESSURE_SAMPLE_MS, TimeUnit.MILLISECONDS);
            }
        });
    }

    void publishSample(int level, long sampledEpoch) {
        main.post(() -> {
            // A sample taken before a newer system trim cannot reopen admission.
            if (sampledEpoch != trimEpoch.get()) return;
            if (level == 0 && sampledEpoch == notifiedTrimEpoch) recoveredTrimEpoch = sampledEpoch;
            publishPressure(systemTrimPending() ? 3 : level, false, false);
        });
    }

    /** Foreground input only. Background work reads this timestamp without taking a UI lock. */
    static void noteInteraction() {
        lastInteractionMs = android.os.SystemClock.elapsedRealtime();
    }

    static boolean hasRecentInteraction(long quietMs) {
        long last = lastInteractionMs;
        return last >= 0 && android.os.SystemClock.elapsedRealtime() - last < quietMs;
    }

    private void sampleLoop() {
        long last = lastInteractionMs;
        long now = android.os.SystemClock.elapsedRealtime();
        long interactionUntilMs = last < 0 ? 0 : last + INPUT_SETTLE_MS;
        boolean mediaActive = HostWorkPriority.DEVICE.mediaActive();
        boolean allocationPressure = nativePressure();
        long delayMs = 0;
        if (!mediaActive && now < interactionUntilMs && !allocationPressure && !systemTrimPending()) {
            if (sampleDeferredSinceMs < 0) sampleDeferredSinceMs = now;
            delayMs = interactionDeferralMs(now, interactionUntilMs, sampleDeferredSinceMs,
                    lastLevel, pss, nativeUpper(), limit);
        }
        if (delayMs == 0) {
            sampleDeferredSinceMs = -1;
            delayMs = sample(mediaActive, allocationPressure);
        }
        if (sampler != null && !sampler.isShutdown()) {
            nextSample = sampler.schedule(this::sampleLoop, delayMs, TimeUnit.MILLISECONDS);
        }
    }

    static long interactionDeferralMs(long now, long interactionUntil, long deferredSince,
            int level, long pss, long upper, long limit) {
        if (level != 0 || pss <= 0 || pss >= limit - 32_000_000 || upper >= limit - 12_000_000)
            return 0;
        return Math.max(0, Math.min(interactionUntil - now,
                MAX_SAMPLE_DEFERRAL_MS - (now - deferredSince)));
    }

    static long nextSampleDelayMs(int level,boolean needsTrim,long pss,long limit){
        return level==0 && !needsTrim && pss>0 && pss<limit-32_000_000
                ? HEALTHY_SAMPLE_MS : PRESSURE_SAMPLE_MS;
    }

    private static long sampleHeadroom(boolean mediaActive) {
        return mediaActive ? 48_000_000 : 32_000_000;
    }

    private long sample(boolean mediaActive, boolean allocationPressure) {
      long sampledEpoch=trimEpoch.get();
      boolean systemTrim=sampledEpoch!=recoveredTrimEpoch;
      try {
        long start=nativeSampleStart();
        boolean healthy=!systemTrim
                && nextSampleDelayMs(lastLevel,allocationPressure,pss,limit)==HEALTHY_SAMPLE_MS
                && nativeUpper()<limit-12_000_000;
        long ceilingKiB=healthy?(limit-sampleHeadroom(mediaActive))/1024:0;
        int decoders=oww242Graphics?PodVideoAnalytics.liveDecoderInstances():0;
        long measured=Math.multiplyExact(memory.budgetKiB(ceilingKiB,oww242Graphics,decoders),1024L);
        if(measured<=0)throw new IllegalStateException("PSS unavailable");
        pss=measured;nativeSample(pss,start);
        int level=pss>=limit-12_000_000?3:pss>=limit-32_000_000?2:0;
        boolean needsTrim=nativePressure() | allocationPressure;if(needsTrim)level=Math.max(level,2);
        if(needsTrim)android.util.Log.i("PodMemoryBudget","allocationPressure budgetPssBytes="+pss+" upperBytes="+nativeUpper()+" "+nativeResidents());
        if(level!=0||lastLevel!=0||systemTrim)publishSample(level,sampledEpoch);
        long now=android.os.SystemClock.elapsedRealtime();
        if((level>0||systemTrim)&&now-lastPurge>=3000){nativePurge();lastPurge=now;}
        return systemTrim?PRESSURE_SAMPLE_MS:nextSampleDelayMs(level,needsTrim,pss,limit);
      }catch(RuntimeException unavailable){publishSample(3,sampledEpoch);return PRESSURE_SAMPLE_MS;}
    }
    public static boolean admitBackground(){return !systemUnderPressure()&&(limit()==0||nativeUpper()+8_000_000<=limit()&&nativeJsAvailable()>=8_000_000);}
    static boolean deferBackground(){return systemUnderPressure()||limit()>0&&(nativeUpper()+4_000_000>limit()||nativeJsAvailable()<4_000_000);}
    static Lease reserveMedia(long bytes,boolean optional){
        if(bytes<0)return null;
        PodProcessMemoryBudget budget=instance;
        if(budget!=null&&budget.limit!=0){
            long guard=budget.oww242Graphics?OWW242_OPTIONAL_MEDIA_HEADROOM:0;
            if(!(optional?nativeReserveOptionalMedia(bytes,guard):nativeReserve(MEDIA,bytes)))return null;
        }
        return new Lease(MEDIA,bytes);
    }
    public static Lease reserve(int owner,long bytes) {
        if(bytes<0)return null;
        if(limit()!=0&&!nativeReserve(owner,bytes))return null;
        return new Lease(owner,bytes);
    }
    static Lease reserveCurrentCodec(long bytes) {
        if(bytes<0||limit()!=0&&!nativeReserveCurrentCodec(bytes))return null;
        return new Lease(MEDIA,bytes);
    }
    public static final class Lease implements AutoCloseable {
        private final int owner;private long bytes;private long generation;private boolean closed;
        private Lease(int owner,long bytes){this.owner=owner;this.bytes=bytes;}
        public synchronized void commit(){if(!closed&&generation==0)generation=limit()==0?-1:nativeCommit(owner,bytes);}
        /** Replace a preflight reservation with the actual allocation. */
        synchronized boolean commitActual(long actual) {
            if(closed||generation!=0||actual<0)return false;
            if(limit()!=0){
                if(actual>bytes&&!nativeReserve(owner,actual-bytes))return false;
                if(actual<bytes)nativeCancel(owner,bytes-actual);
            }
            bytes=actual;
            commit();
            return true;
        }
        @Override public synchronized void close(){if(closed)return;closed=true;if(limit()==0)return;if(generation==0)nativeCancel(owner,bytes);else nativeRelease(owner,bytes,generation);}
    }
    @Override public void onTrimMemory(int level){
        if(level==TRIM_MEMORY_UI_HIDDEN)pressure(3,false);
        else if(level>=TRIM_MEMORY_RUNNING_LOW)systemMemoryPressure();
    }
    @Override public void onLowMemory(){systemMemoryPressure();}
    @Override public void onConfigurationChanged(Configuration configuration){}
    private static native void nativeConfigure(long bytes);
    private static native long nativeSampleStart();
    private static native void nativeSample(long pss,long generation);
    private static native boolean nativePressure();
    private static native void nativePurge();
    private static native long nativeUpper();
    private static native long nativeJsAvailable();
    private static native boolean nativeReserveOptionalMedia(long bytes,long extraHeadroom);
    private static native String nativeResidents();
    private static native boolean nativeReserve(int owner,long bytes);
    private static native boolean nativeReserveCurrentCodec(long bytes);
    private static native long nativeCommit(int owner,long bytes);
    private static native void nativeCancel(int owner,long bytes);
    private static native void nativeRelease(int owner,long bytes,long generation);
}
