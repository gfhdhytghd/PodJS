package dev.podjs.runtime;

import android.os.Handler;
import android.os.Looper;
import android.view.MotionEvent;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
public class PodRasterPagerTest {
    private final List<Integer> moves=new ArrayList<>();
    private int armed,ended,taps,raw;
    private boolean nativePreview;
    private final PodRasterPager pager=new PodRasterPager(new PodRasterPager.Host(){
        public void arm(){armed++;}
        public boolean begin(){return true;}
        public boolean hasNativePreview(){return nativePreview;}
        public void move(int dx){moves.add(dx);}
        public void end(){ended++;}
        public void configure(int cur,int prev,int next,int width){}
        public boolean raw(MotionEvent event){raw++;return true;}
        public void contact(boolean active){}
        public void result(int owner,int dx,boolean held,float y){taps+=dx;}
    },new Handler(Looper.getMainLooper()),8);

    private void region() throws Exception{
        pager.configure(new JSONObject("{owner:1,current:3,next:4,previous:2,width:100,scale:1,left:10,right:90,top:0,bottom:100,tapZones:[0,33,66,100]}"));
    }
    private boolean event(int action,int x,int y,int t){
        MotionEvent e=MotionEvent.obtain(1000,1000+t,action,x,y,0);
        try{return pager.take(e);}finally{e.recycle();}
    }
    @Test public void nativeBufferPreviewsBeforeGuestTexturesRegister() throws Exception{
        nativePreview=true;
        pager.configure(new JSONObject("{owner:1,current:-1,next:-1,previous:-1,width:100,scale:1,left:10,right:90,top:0,bottom:100}"));
        event(MotionEvent.ACTION_DOWN,75,50,0);
        event(MotionEvent.ACTION_MOVE,40,50,10);
        event(MotionEvent.ACTION_UP,30,50,35);
        assertEquals(Arrays.asList(-35),moves);
        assertEquals(1,taps);
    }
    @Test public void previewFirstMoveAndReturnToOriginWithoutCommittingADrag() throws Exception{
        region();assertTrue(event(MotionEvent.ACTION_DOWN,70,50,0));
        assertTrue(event(MotionEvent.ACTION_MOVE,68,50,10));
        assertTrue(event(MotionEvent.ACTION_MOVE,70,50,16));
        assertTrue(event(MotionEvent.ACTION_UP,70,50,22));
        assertEquals(Arrays.asList(-2,0),moves);
        assertEquals(1,armed);assertEquals(1,ended);assertEquals(1,taps);
    }
    @Test public void verticalGestureAfterSmallPreviewReplaysOnlyTheDown() throws Exception{
        region();event(MotionEvent.ACTION_DOWN,50,50,0);
        event(MotionEvent.ACTION_MOVE,47,50,10);
        assertFalse(event(MotionEvent.ACTION_MOVE,47,72,20));
        assertEquals(1,raw);assertEquals(1,ended);assertEquals(0,taps);
        assertFalse(event(MotionEvent.ACTION_UP,47,72,30));
    }
    @Test public void chapterPromotionKeepsExactlyOneRelease() throws Exception{
        region();event(MotionEvent.ACTION_DOWN,75,50,0);event(MotionEvent.ACTION_MOVE,40,50,10);
        pager.configure(new JSONObject("{owner:1}"));region();
        event(MotionEvent.ACTION_UP,30,50,35);
        assertEquals(1,taps);assertFalse(event(MotionEvent.ACTION_UP,30,50,40));
    }
}
