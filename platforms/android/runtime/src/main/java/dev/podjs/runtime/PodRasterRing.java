package dev.podjs.runtime;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.PorterDuff;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.FrameLayout;
import java.io.File;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import org.json.JSONArray;
import org.json.JSONObject;

/** Immutable page buffers are filled by the shaping worker. The compositor
 * thread owns the presentation cursor, including unfulfilled relative turns. */
final class PodRasterRing {
    static native long prepare(Bitmap bitmap,int width,int height,int background);
    static native void release(long buffer);
    private static native long mount(Surface surface);
    private static native boolean bind(long ring,int id,long buffer);
    private static native void drop(long ring,int id);
    private static native void display(long ring,int current,int neighbor,int dx,long sequence,int kind,int position,boolean measure);
    private static native void report(long ring,String path);
    private static native void unmount(long ring);

    static final class Buffers {
        private final LinkedHashMap<Integer,Long> cache=new LinkedHashMap<>(16,.75f,true);
        private int generation;
        private Runnable published;
        synchronized int generation(){return generation;}
        synchronized void onPublished(Runnable listener){published=listener;}
        synchronized void clear(){
            generation++;
            for(long ptr:cache.values())release(ptr);
            cache.clear();
        }
        private boolean closed;
        int add(int epoch,int key,Bitmap image,int w,int h,int background) {
            if(key<=0)return 0;
            long ptr=prepare(image,w,h,background);
            if(ptr==0)return 0;
            synchronized(this){
                if(closed||epoch!=generation){release(ptr);return 0;}
                if(cache.size()>=16)release(cache.remove(cache.keySet().iterator().next()));
                Long previous=cache.put(key,ptr);
                if(previous!=null)release(previous);
                if(published!=null)published.run();
                return key;
            }
        }
        synchronized boolean attach(long ring,int id){
            Long ptr=cache.get(id);
            return ptr!=null&&bind(ring,id,ptr);
        }
        synchronized void close(){
            closed=true;
            for(long ptr:cache.values())release(ptr);
            cache.clear();
        }
    }
    private final View view;
    private final Buffers buffers;
    private final File trace;
    private boolean measure;
    private HandlerThread thread;
    private Handler worker;
    private SurfaceView parent;
    private boolean enabled,settled,dragging;
    private volatile boolean ready;
    private float scale;
    private long ring;
    private int scope,center,cursor,shown;
    private long lastInput,lastNotified,awaitingScene,acknowledgedInput;
    private static final class Turn {
        final long sequence;
        final int direction;
        final java.util.function.Consumer<Boolean> result;
        final long received=android.os.SystemClock.uptimeMillis();
        Turn(long sequence,int direction,java.util.function.Consumer<Boolean> result){
            this.sequence=sequence;this.direction=direction;this.result=result;
        }
    }
    private int[] ids=new int[9];
    private final HashSet<Integer> bound=new HashSet<>();
    private final ArrayDeque<Turn> pending=new ArrayDeque<>();
    private final Runnable continueDrain=this::drain;
    private long lastAdvance;
    private boolean alternateFeedback;
    private final Runnable settle=()->{
        if(ring!=0&&!dragging&&settled&&pending.isEmpty()&&acknowledgedInput>=lastInput){
            cursor=center;
            display(ring,0,0,0,0,0,cursor,false);
            shown=0;
        }
        if(ring!=0&&measure)report(ring,tracePath());
    };
    PodRasterRing(View view,Buffers buffers){
        this.view=view;this.buffers=buffers;
        trace=new File(view.getContext().getCacheDir(),"raster-ring.trace");
    }
    private String tracePath(){return trace.getAbsolutePath();}
    private void createParent(FrameLayout container,FrameLayout.LayoutParams layout){
        if(worker==null){
            thread=new HandlerThread("PodPageCompositor",android.os.Process.THREAD_PRIORITY_DISPLAY);
            thread.start();worker=new Handler(thread.getLooper());
            buffers.onPublished(()->worker.post(()->{bindWindow();drain();}));
        }
        measure=(view.getContext().getApplicationInfo().flags&android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0&&trace.isFile();
        SurfaceView layer=new SurfaceView(view.getContext());
        parent=layer;
        layer.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        layer.setZOrderOnTop(true);
        layer.getHolder().setFormat(PixelFormat.TRANSLUCENT);
        layer.getHolder().addCallback(new SurfaceHolder.Callback(){
            public void surfaceCreated(SurfaceHolder holder){
                Canvas canvas=holder.lockCanvas();
                if(canvas!=null){canvas.drawColor(Color.TRANSPARENT,PorterDuff.Mode.CLEAR);holder.unlockCanvasAndPost(canvas);}
                long created=mount(holder.getSurface());
                worker.post(()->{destroyRing();ring=created;bindWindow();});
            }
            public void surfaceChanged(SurfaceHolder holder,int format,int w,int h){}
            public void surfaceDestroyed(SurfaceHolder holder){worker.post(()->destroyRing());}
        });
        container.addView(layer,layout);
    }
    void configure(JSONObject cfg){
        JSONObject window=cfg.optJSONObject("ring");
        if(window==null||!(view.getParent() instanceof FrameLayout)){disable();return;}
        JSONArray values=window.optJSONArray("buffers");
        if(values==null||values.length()!=9){disable();return;}
        scale=(float)cfg.optDouble("scale");
        int x=Math.round((float)window.optDouble("x")*scale);
        int y=Math.round((float)cfg.optDouble("y")*scale);
        int width=Math.round(cfg.optInt("width")*scale);
        int height=Math.round((float)cfg.optDouble("bottom")*scale)-y;
        if(width<=0||height<=0){disable();return;}
        int[] updated=new int[9];
        for(int i=0;i<9;i++)updated[i]=values.optInt(i);
        boolean available=false;
        for(int id:updated)available|=id!=0;
        if(!available){disable();return;}
        FrameLayout.LayoutParams layout=new FrameLayout.LayoutParams(width,height);
        layout.leftMargin=x;layout.topMargin=y;
        if(parent==null)createParent((FrameLayout)view.getParent(),layout);
        else{
            FrameLayout.LayoutParams old=(FrameLayout.LayoutParams)parent.getLayoutParams();
            if(old.width!=width||old.height!=height||old.leftMargin!=x||old.topMargin!=y)parent.setLayoutParams(layout);
        }
        int nextScope=window.optInt("scope"),nextCenter=window.optInt("center");
        enabled=true;
        worker.post(()->{
            if(scope!=nextScope){
                dragging=false;lastInput=lastNotified=awaitingScene=0;cursor=nextCenter;scope=nextScope;shown=0;
                if(ring!=0)display(ring,0,0,0,0,0,cursor,false);
            }
            acknowledgedInput=window.optLong("acknowledgedInput");
            settled=window.optBoolean("settled",true);center=nextCenter;ids=updated;bindWindow();
            if(awaitingScene!=0&&acknowledgedInput>=awaitingScene){
                awaitingScene=0;cursor=center;shown=0;
                if(ring!=0)display(ring,0,0,0,0,0,cursor,false);
            }else if(shown==0&&pending.isEmpty())cursor=center;
            drain();
            scheduleSettle();
        });
    }
    private void bindWindow(){
        if(ring==0)return;
        for(int id:ids)if(id!=0&&!bound.contains(id)&&buffers.attach(ring,id))bound.add(id);
        ready=bufferAt(center)!=0;
        for(int id:new HashSet<>(bound)){
            if(id!=shown&&Arrays.stream(ids).noneMatch(value->value==id)){
                drop(ring,id);bound.remove(id);
            }
        }
    }
    private int bufferAt(int position){
        int i=position-center+4;
        return i>=0&&i<ids.length&&bound.contains(ids[i])?ids[i]:0;
    }
    private void notifyTurn(Turn turn,boolean composited){
        lastNotified=turn.sequence;
        view.post(()->turn.result.accept(composited));
    }
    private void handoff(){
        while(!pending.isEmpty())notifyTurn(pending.removeFirst(),false);
    }
    private void drain(){
        if(pending.isEmpty())return;
        Turn turn=pending.peekFirst();
        long now=android.os.SystemClock.uptimeMillis();
        long deadline=turn.received+250;
        if(awaitingScene!=0){
            if(now>=deadline)handoff();
            else worker.postAtTime(continueDrain,deadline);
            return;
        }
        if(now<lastAdvance+17){
            worker.removeCallbacks(continueDrain);
            worker.postAtTime(continueDrain,lastAdvance+17);
            return;
        }
        int dest=cursor+turn.direction;
        int id=bufferAt(dest);
        if(ring==0||id==0){
            int slot=dest-center+4;
            boolean requested=slot>=0&&slot<ids.length&&ids[slot]!=0;
            // A declared text page is filled by the worker. An undeclared
            // rich page is drawn by the guest. A failed allocation must also
            // return to the scene even when the compositor has no buffers.
            if(now<deadline&&(requested||acknowledgedInput<lastNotified)){
                worker.removeCallbacks(continueDrain);
                worker.postAtTime(continueDrain,deadline);
                return;
            }
            awaitingScene=turn.sequence;pending.removeFirst();notifyTurn(turn,false);
            if(!pending.isEmpty())worker.post(continueDrain);
            return;
        }
        lastAdvance=now;cursor=dest;pending.removeFirst();shown=id;
        display(ring,id,0,0,turn.sequence,1,cursor,measure);
        notifyTurn(turn,true);
        if(!pending.isEmpty())worker.postDelayed(continueDrain,17);
    }
    void turn(int direction,long sequence,java.util.function.Consumer<Boolean> result){
        if(worker==null||direction==0){result.accept(false);return;}
        Turn turn=new Turn(sequence,direction,result);
        boolean nativeOwner=enabled;
        worker.post(()->{
            if(!nativeOwner){notifyTurn(turn,false);return;}
            dragging=false;lastInput=sequence;pending.addLast(turn);
            int id=shown!=0?shown:bufferAt(cursor);
            if(ring!=0&&(pending.size()>1||awaitingScene!=0||bufferAt(cursor+direction)==0)){
                alternateFeedback=!alternateFeedback;
                if(id!=0)shown=id;
                display(ring,id,0,-direction*(alternateFeedback?8:3),sequence,3,cursor,measure);
            }
            drain();scheduleSettle();
        });
    }
    boolean enabled(){return enabled&&ready;}
    void move(int logicalDelta,long sequence){
        int delta=Math.round(logicalDelta*scale);
        worker.post(()->{
            if(ring==0)return;
            int current=shown!=0?shown:bufferAt(cursor),neighbor=bufferAt(cursor+(delta<0?1:-1));
            if(current!=0){
                dragging=true;shown=current;
                worker.removeCallbacks(settle);
                // Keep the current page under the finger while the producer
                // fills its neighbor. The guest scene remains underneath.
                int displacement=neighbor==0?delta/8:delta;
                display(ring,current,neighbor,displacement,sequence,2,cursor,measure);
            }
        });
    }
    void cancelMove(){
        if(!enabled)return;
        worker.post(()->{
            dragging=false;
            if(ring!=0&&shown!=0)display(ring,shown,0,0,0,0,cursor,false);
            scheduleSettle();
        });
    }
    private void scheduleSettle(){
        worker.removeCallbacks(settle);
        worker.postDelayed(settle,250);
    }
    private void destroyRing(){
        if(ring!=0){if(measure)report(ring,tracePath());unmount(ring);ring=0;}
        bound.clear();shown=0;ready=false;
    }
    void disable(){
        if(!enabled)return;
        enabled=false;
        if(parent!=null&&parent.getParent() instanceof FrameLayout)((FrameLayout)parent.getParent()).removeView(parent);
        parent=null;
        worker.post(()->{handoff();scope=0;ids=new int[9];destroyRing();});
    }
    void close(){disable();buffers.onPublished(null);if(thread!=null)thread.quitSafely();buffers.close();}
}
