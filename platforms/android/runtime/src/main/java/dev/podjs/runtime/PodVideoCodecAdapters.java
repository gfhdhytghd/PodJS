package dev.podjs.runtime;

import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.*;
import android.view.Surface;
import java.nio.ByteBuffer;
import java.util.function.IntSupplier;
import androidx.media3.decoder.CryptoInfo;
import androidx.media3.exoplayer.mediacodec.DefaultMediaCodecAdapterFactory;
import androidx.media3.exoplayer.mediacodec.MediaCodecAdapter;
import androidx.media3.exoplayer.mediacodec.SynchronousMediaCodecAdapter;

/** Counts each actual Media3 video codec, including replacement codecs. */
final class PodVideoCodecAdapters implements MediaCodecAdapter.Factory {
    private final MediaCodecAdapter.Factory delegate;
    private final String owner;
    private final boolean watchR;
    private final PodVideoAnalytics analytics;
    private final IntSupplier priority;
    private final Object identity;private final java.util.function.LongSupplier generation;
    PodVideoCodecAdapters(MediaCodecAdapter.Factory delegate,String owner,IntSupplier priority){this(delegate,owner,owner,()->0,priority);}
    PodVideoCodecAdapters(MediaCodecAdapter.Factory delegate,String purpose,Object identity,java.util.function.LongSupplier generation,IntSupplier priority){this(delegate,purpose,identity,generation,priority,null);}
    PodVideoCodecAdapters(MediaCodecAdapter.Factory delegate,String purpose,Object identity,java.util.function.LongSupplier generation,IntSupplier priority,PodVideoAnalytics analytics){
        this(delegate,purpose,identity,generation,priority,analytics,false);
    }
    PodVideoCodecAdapters(MediaCodecAdapter.Factory delegate,String purpose,Object identity,
            java.util.function.LongSupplier generation,IntSupplier priority,PodVideoAnalytics analytics,boolean watchR){
        this.watchR=watchR;
        this.analytics=analytics;this.delegate=delegate;this.owner=purpose;this.identity=identity;this.generation=generation;this.priority=priority;}
    // The API 30 watch uses Media3's synchronous adapter. Keep the platform
    // handle for this creation only. No reflection or shared factory state.
    private static final class WatchFactory extends SynchronousMediaCodecAdapter.Factory {
        private MediaCodec platform;
        @Override protected MediaCodec createCodec(MediaCodecAdapter.Configuration config)throws java.io.IOException {
            return platform=super.createCodec(config);
        }
    }
    public MediaCodecAdapter createAdapter(MediaCodecAdapter.Configuration config)throws java.io.IOException {
        String mime=config.mediaFormat.getString(MediaFormat.KEY_MIME);
        if(mime==null||!mime.startsWith("video/")){
            AutoCloseable charge=PodMediaMemoryAccounting.reserveResource(identity,generation.getAsLong(),priority.getAsInt(),PodMediaMemoryBudget.Kind.AUDIO_CODEC,1_000_000L);
            if(charge==null)throw new PodVideoCodecGate.ByteAdmissionDenied(priority.getAsInt());
            try{MediaCodecAdapter codec=delegate.createAdapter(config);PodMediaMemoryAccounting.commitResource(charge);return new Counted(codec,null,charge);}
            catch(java.io.IOException|RuntimeException|Error error){PodMediaMemoryAccounting.close(charge);throw error;}
        }
        long started=SystemClock.uptimeMillis();
        PodVideoCodecGate.Permit permit;
        try{permit=PodVideoCodecGate.PROCESS.await(identity,generation.getAsLong(),owner,priority.getAsInt(),estimatedVideoBytes(config.mediaFormat));}
        catch(java.io.IOException e){trace("codec_admission_denied",started);throw e;}
        trace("codec_admission_wait",started);
        long factoryStarted=SystemClock.uptimeMillis();
        boolean created=false;
        try{
            WatchFactory watch=watchR&&delegate instanceof DefaultMediaCodecAdapterFactory?new WatchFactory():null;
            MediaCodecAdapter codec=(watch==null?delegate:watch).createAdapter(config);
            created=true;
            permit.created();
            return new Counted(codec,permit,null,watch==null?null:watch.platform::release);
        }
        catch(java.io.IOException|RuntimeException e){permit.close();e.addSuppressed(new PodVideoCodecGate.FactoryFailure());throw e;}
        catch(Error e){permit.close();throw e;}
        finally{trace(created?"codec_factory":"codec_factory_failed",factoryStarted);}
    }
    private void trace(String stage,long started){
        if(analytics!=null)analytics.timedStage(stage,SystemClock.uptimeMillis()-started);
    }
    static long estimatedVideoBytes(MediaFormat format){
        int width=format.containsKey(MediaFormat.KEY_WIDTH)?format.getInteger(MediaFormat.KEY_WIDTH):0;
        int height=format.containsKey(MediaFormat.KEY_HEIGHT)?format.getInteger(MediaFormat.KEY_HEIGHT):0;
        if(width<=0||height<=0)return 6_000_000L;
        // Eight aligned YUV420 output buffers plus fixed codec overhead. Surface
        // queues, compressed samples and audio retain separate reservations.
        long w=((long)width+63)&~63L,h=((long)height+63)&~63L;
        try{return Math.addExact(2_000_000L,Math.multiplyExact(Math.multiplyExact(w,h),12));}catch(ArithmeticException overflow){return Long.MAX_VALUE;}
    }
    static final class Counted implements MediaCodecAdapter {
        private final Runnable platformRelease;
        final MediaCodecAdapter codec;final PodVideoCodecGate.Permit permit;final AutoCloseable charge;private boolean released;
        Counted(MediaCodecAdapter codec,PodVideoCodecGate.Permit permit,AutoCloseable charge){this(codec,permit,charge,null);}
        Counted(MediaCodecAdapter codec,PodVideoCodecGate.Permit permit,AutoCloseable charge,Runnable platformRelease){
            this.codec=codec;this.permit=permit;this.charge=charge;this.platformRelease=platformRelease;
        }
        public int dequeueInputBufferIndex(){return codec.dequeueInputBufferIndex();}
        public int dequeueOutputBufferIndex(MediaCodec.BufferInfo info){return codec.dequeueOutputBufferIndex(info);}
        public MediaFormat getOutputFormat(){return codec.getOutputFormat();}
        public ByteBuffer getInputBuffer(int i){return codec.getInputBuffer(i);}
        public ByteBuffer getOutputBuffer(int i){return codec.getOutputBuffer(i);}
        public void queueInputBuffer(int i,int offset,int size,long time,int flags){codec.queueInputBuffer(i,offset,size,time,flags);}
        public void queueSecureInputBuffer(int i,int offset,CryptoInfo crypto,long time,int flags){codec.queueSecureInputBuffer(i,offset,crypto,time,flags);}
        public void releaseOutputBuffer(int i,boolean render){codec.releaseOutputBuffer(i,render);}
        public void releaseOutputBuffer(int i,long time){codec.releaseOutputBuffer(i,time);}
        public void flush(){codec.flush();}
        public synchronized void release(){
            if(released)return;
            try{codec.release();}
            catch(IllegalStateException stopFailure){
                // On Android 11 Media3 calls stop() before release(). Some
                // devices reject stop() during an active swap. Require an
                // acknowledged platform release before returning the permit.
                if(platformRelease==null)throw stopFailure;
                try{platformRelease.run();}
                catch(RuntimeException failure){if(failure!=stopFailure)failure.addSuppressed(stopFailure);throw failure;}
                android.util.Log.i("PodVideoCodec","platform_release_confirmed");
            }
            released=true;
            if(permit!=null)permit.close();
            PodMediaMemoryAccounting.close(charge);
        }
        public void setOnFrameRenderedListener(OnFrameRenderedListener listener,Handler handler){codec.setOnFrameRenderedListener((adapter,time,nano)->listener.onFrameRendered(this,time,nano),handler);}
        public boolean registerOnBufferAvailableListener(OnBufferAvailableListener listener){return codec.registerOnBufferAvailableListener(listener);}
        public void setOutputSurface(Surface surface){codec.setOutputSurface(surface);}
        public void detachOutputSurface(){codec.detachOutputSurface();}
        public void setParameters(Bundle parameters){codec.setParameters(parameters);}
        public void setVideoScalingMode(int mode){codec.setVideoScalingMode(mode);}
        public boolean needsReconfiguration(){return codec.needsReconfiguration();}
        public PersistableBundle getMetrics(){return codec.getMetrics();}
    }
}
