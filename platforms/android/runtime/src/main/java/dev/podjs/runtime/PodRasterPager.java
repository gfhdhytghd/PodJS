package dev.podjs.runtime;

import android.os.Handler;
import android.view.MotionEvent;
import org.json.JSONObject;

/** Arbitrates the opt-in pan region. Ordinary taps, vertical pans and
 * multitouch retain the original input path. Rendering uses the pinned scene. */
final class PodRasterPager {
    interface Host {
        void configure(int current,int previous,int next,int width);
        default void arm() {}
        boolean begin();
        default boolean hasNativePreview(){return false;}
        void move(int delta);
        void end();
        default void finish(boolean committing){end();}
        boolean raw(MotionEvent e);
        void result(int owner,int direction,boolean held,float y);
        void contact(boolean active);
    }
    private final Host host;
    private final Handler loop;
    private final int slop;
    private int owner,current=-1,previous=-1,next=-1,width;
    private int activeOwner;
    private float activeScale;
    private float left,top,right,bottom,scale,originY,startX,startY;
    private boolean dragging,rendering,held,canHold,discard;
    private int lastDelta,tapDirection;
    private boolean panContact;
    private float tapLeft,tapPreviousEnd,tapNextStart,tapRight;
    private MotionEvent down;
    private final Runnable hold = this::longPress;

    PodRasterPager(Host host,Handler loop,int slop) {
        this.host=host;this.loop=loop;this.slop=slop;
    }
    void configure(JSONObject cfg) {
        int id=cfg.optInt("owner");
        if(!cfg.has("current")){
            if(id==owner){
                // A mounted reader can withdraw and re-register its viewport
                // during chapter promotion. Keep the captured pointer until UP.
                loop.removeCallbacks(hold);
                if(rendering)host.end();
                rendering=false;owner=0;current=previous=next=-1;
                host.configure(-1,-1,-1,0);
            }
            return;
        }
        int image=cfg.optInt("current",-1);
        boolean resuming=owner==0&&id==activeOwner&&(down!=null||dragging||held);
        if(id!=owner&&!resuming)cancel();
        owner=id;current=image;previous=cfg.optInt("previous",-1);next=cfg.optInt("next",-1);
        scale=(float)cfg.optDouble("scale",0);width=cfg.optInt("width");
        originY=(float)cfg.optDouble("y",0);
        left=(float)cfg.optDouble("left")*scale;right=(float)cfg.optDouble("right")*scale;
        top=(float)cfg.optDouble("top")*scale;bottom=(float)cfg.optDouble("bottom")*scale;
        canHold=cfg.optBoolean("hold");
        org.json.JSONArray zones=cfg.optJSONArray("tapZones");
        if(zones!=null && zones.length()==4){
            tapLeft=(float)zones.optDouble(0)*scale;tapPreviousEnd=(float)zones.optDouble(1)*scale;
            tapNextStart=(float)zones.optDouble(2)*scale;tapRight=(float)zones.optDouble(3)*scale;
        }else tapLeft=tapPreviousEnd=tapNextStart=tapRight=0;
        host.configure(current,previous,next,width);
        if(resuming&&down!=null&&!dragging&&!held)loop.postAtTime(hold,down.getDownTime()+500);
        if(dragging&&!rendering)showDrag();
    }
    void reset(){cancel();owner=0;current=previous=next=-1;}
    boolean configured(){return owner!=0;}
    boolean active(){return rendering;}
    boolean coldDrag(){return dragging&&!rendering;}
    private void showDrag(){
        if(!rendering && (host.hasNativePreview() || current>=0 && (lastDelta<0?next:previous)>=0))
            rendering=host.begin();
        if(rendering)host.move(lastDelta);
    }
    private void longPress(){
        if(down==null||dragging)return;
        if(!canHold){replayDown();return;}
        endPreview();releaseDown();held=true;host.result(activeOwner,0,true,startY/activeScale-originY);
    }
    private void releaseDown(){
        loop.removeCallbacks(hold);
        if(down!=null){down.recycle();down=null;}
    }
    private void endPreview(){if(rendering){host.end();rendering=false;}}
    private void replayDown(){
        endPreview();
        MotionEvent e=down;down=null;loop.removeCallbacks(hold);
        host.contact(false);
        if(e!=null){try{host.raw(e);}finally{e.recycle();}}
    }
    void cancel(){
        if(down!=null||dragging||held){discard=true;releaseDown();if(rendering)host.end();host.contact(false);}
        dragging=false;rendering=false;held=false;
    }
    boolean take(MotionEvent e){
        int action=e.getActionMasked();
        if(action==MotionEvent.ACTION_DOWN){
            cancel();discard=false;
            float x=e.getX(),y=e.getY();
            if(owner==0||width<=0||scale<=0||y<top||y>=bottom)return false;
            panContact=x>=left&&x<right;
            tapDirection=x>=tapLeft&&x<tapPreviousEnd?-1:x>tapNextStart&&x<=tapRight?1:0;
            if(!panContact&&tapDirection==0)return false;
            activeOwner=owner;activeScale=scale;startX=x;startY=y;down=MotionEvent.obtain(e);host.contact(true);
            if(panContact)host.arm();
            loop.postAtTime(hold,e.getDownTime()+500);
            return true;
        }
        if(discard)return true;
        if(down==null&&!dragging&&!held)return false;
        if(action==MotionEvent.ACTION_CANCEL){cancel();return true;}
        if(owner==0){
            if(action==MotionEvent.ACTION_UP||action==MotionEvent.ACTION_POINTER_DOWN)cancel();
            return true;
        }
        if(held){if(action==MotionEvent.ACTION_UP){held=false;host.contact(false);}return true;}
        float dx=e.getX()-startX,dy=e.getY()-startY;
        if(down!=null&&!dragging){
            if(action==MotionEvent.ACTION_POINTER_DOWN || Math.abs(dy)>slop&&Math.abs(dy)>=Math.abs(dx)){
                replayDown();return false;
            }
            if(Math.abs(dx)>slop && Math.abs(dx)>Math.abs(dy)){
                if(!panContact){replayDown();return false;}
                dragging=true;loop.removeCallbacks(hold);
            }else if(action==MotionEvent.ACTION_UP){
                if(tapDirection!=0){
                    endPreview();releaseDown();host.contact(false);host.result(activeOwner,tapDirection,false,0);return true;
                }
                replayDown();return false;
            }
            else {
                // Preview small horizontal motion immediately. Gesture slop
                // still governs whether the release is a tap, drag or hold.
                if(panContact&&action==MotionEvent.ACTION_MOVE&&(rendering||Math.abs(dx)>Math.abs(dy))){
                    lastDelta=Math.round(dx/activeScale);
                    if(lastDelta!=0||rendering)showDrag();
                }
                return true;
            }
        }
        if(action==MotionEvent.ACTION_POINTER_DOWN){
            if(rendering)host.end();
            rendering=false;dragging=false;replayDown();
            return false;
        }
        int delta=Math.round(dx/activeScale);
        if(action==MotionEvent.ACTION_UP){
            int direction=Math.abs(dx/activeScale)>=28?(dx<0?1:-1):0;
            dragging=false;releaseDown();if(rendering)host.finish(direction!=0);rendering=false;host.contact(false);
            host.result(activeOwner,direction,false,0);
        }else if(action==MotionEvent.ACTION_MOVE){lastDelta=delta;showDrag();}
        return true;
    }
}
