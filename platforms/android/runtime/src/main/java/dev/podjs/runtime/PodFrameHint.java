package dev.podjs.runtime;

import android.content.Context;
import android.os.Build;
import android.os.PerformanceHintManager;
import android.os.Process;

/** Feedback for the UI thread's actual callback workload on ADPF-capable hosts. */
final class PodFrameHint implements AutoCloseable {
    private final Context context;
    private Session session;
    private boolean enabled;
    PodFrameHint(Context context){this.context=context;}
    void active(boolean value) {
        if(value==enabled)return;
        enabled=value;
        if(!value){if(session!=null)session.close();session=null;return;}
        if(Build.VERSION.SDK_INT>=31)session=Session.open(context);
    }
    void report(long duration){if(session!=null&&duration>0)session.report(duration);}
    @Override public void close(){active(false);}
    @android.annotation.TargetApi(31)
    private static final class Session {
        private final PerformanceHintManager.Session hint;
        private Session(PerformanceHintManager.Session hint){this.hint=hint;}
        static Session open(Context context){
            PerformanceHintManager manager=context.getSystemService(PerformanceHintManager.class);
            if(manager==null)return null;
            try{
                PerformanceHintManager.Session hint=manager.createHintSession(new int[]{Process.myTid()},16_666_667);
                return hint==null?null:new Session(hint);
            }catch(IllegalStateException|SecurityException|UnsupportedOperationException e){return null;}
        }
        void report(long duration){hint.reportActualWorkDuration(duration);}
        void close(){hint.close();}
    }
}
