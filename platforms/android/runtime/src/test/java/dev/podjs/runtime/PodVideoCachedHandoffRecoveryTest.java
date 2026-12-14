package dev.podjs.runtime;

import static org.junit.Assert.*;
import static dev.podjs.runtime.PodVideoGeometryRecoveryTest.*;
import android.graphics.Bitmap;
import android.os.Looper;
import android.view.*;
import android.widget.FrameLayout;
import androidx.media3.common.VideoSize;
import androidx.media3.exoplayer.ExoPlayer;
import java.lang.reflect.Method;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.*;

/** Exercises real cache-overlay handoff scheduling without opening any media. */
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@RunWith(RobolectricTestRunner.class) @Config(sdk=30) @LooperMode(LooperMode.Mode.PAUSED)
public class PodVideoCachedHandoffRecoveryTest {
 static void cached(Fixture f,Object s,String binding)throws Exception{
  f.set(s,"autoplay",true);f.set(s,"frameBinding",binding);
  PodVideoKeyframes frames=(PodVideoKeyframes)field(PodVideoSessionServices.class,"keyframes").get(f.service);
  frames.put(binding,Bitmap.createBitmap(320,180,Bitmap.Config.ARGB_8888));f.invoke(s,"revealKeyframe");assertNotNull(f.get(s,"cachedFrame"));
 }
 static ExoPlayer player(Fixture f,Object s)throws Exception{return (ExoPlayer)f.get(s,"player");}
 @SuppressWarnings("unchecked") static void queueCompletedPaint(Texture texture)throws Exception{
  Method capture=ViewTreeObserver.class.getDeclaredMethod("captureFrameCommitCallbacks");capture.setAccessible(true);
  List<Runnable> callbacks=(List<Runnable>)capture.invoke(texture.getViewTreeObserver());assertEquals(1,callbacks.size());
  callbacks.forEach(Runnable::run);
  // Leave Session's completion queued so a reset invalidates an already
  // successful receipt, rather than merely cancelling an unarmed wait.
  Shadows.shadowOf(Looper.getMainLooper()).runOneTask();
 }
 // A paused Media3 decoder can submit its only buffer without a matching
 // SurfaceTexture update on API 30. A cached page must keep its cover until
 // the texture really updates and commits, even when the output is retried.
 static final class MissingUpdate extends Fixture {
  final Object s=slot("current",false);
  int stops,restarts;boolean playing,failRestart;int playback=androidx.media3.common.Player.STATE_READY;
  MissingUpdate()throws Exception{
   cached(this,s,"missing-update");
   ExoPlayer p=player(this,s);
   set(s,"player",java.lang.reflect.Proxy.newProxyInstance(ExoPlayer.class.getClassLoader(),
    new Class<?>[]{ExoPlayer.class},(self,m,args)->{
     if(m.getName().equals("stop")){stops++;return null;}
     if(m.getName().equals("prepare")){assertEquals(1,stops);restarts++;if(failRestart)throw new IllegalStateException();return null;}
     if(m.getName().equals("getPlaybackState"))return playback;
     if(m.getName().equals("getPlayWhenReady")&&playing)return true;
     if(m.getName().equals("seekTo"))throw new AssertionError("keep the original playback position");
     return m.invoke(p,args);
    }));
   set(s,"hasUpdatedFrame",false);
   set(s,"state","ready");
  }
  void rendered()throws Exception{
   Method m=type.getDeclaredMethod("renderedFrame",PodVideoSessionServices.Callback.class);
   m.setAccessible(true);m.invoke(s,new Reply());
  }
 }
 @Test public void missingTextureUpdatePreparesOnceAndStillRequiresARealCommit()throws Exception{
  try(MissingUpdate f=new MissingUpdate()){
   f.rendered();idle(50);assertEquals(0,f.restarts);
   idle(700);assertEquals(1,f.stops);assertEquals(1,f.restarts);assertFalse((boolean)f.get(f.s,"hasRenderedFirstFrame"));assertEquals(0,f.texture(f.s).readbacks);
   assertNotNull(f.get(f.s,"cachedFrame"));assertFalse(player(f,f.s).getPlayWhenReady());
   f.rendered();idle(900);assertEquals(1,f.restarts);
   f.set(f.s,"hasUpdatedFrame",true);f.invoke(f.s,"finishDecodedFrame");
   assertNotNull(f.get(f.s,"cachedFrame"));assertFalse(player(f,f.s).getPlayWhenReady());
   assertEquals(1,f.texture(f.s).commit());assertNull(f.get(f.s,"cachedFrame"));assertTrue(player(f,f.s).getPlayWhenReady());
  }
 }
 @Test public void rejectedReprepareFailsTheSessionWithoutASecondRetry()throws Exception{
  try(MissingUpdate f=new MissingUpdate()){
   f.failRestart=true;f.rendered();idle(1100);
   assertEquals(1,f.restarts);assertEquals("error",f.get(f.s,"state"));assertEquals("prepare_failed",f.get(f.s,"errorCode"));
   assertNull(f.get(f.s,"player"));assertNull(f.get(f.s,"cachedFrame"));
  }
 }
 @Test public void userPauseDuringRecoveryKeepsTheCommittedFramePaused()throws Exception{
  try(MissingUpdate f=new MissingUpdate()){
   f.rendered();idle(500);assertEquals(1,f.restarts);
   f.set(f.s,"autoplay",false);f.set(f.s,"hasUpdatedFrame",true);f.rendered();
   assertNotNull(f.get(f.s,"cachedFrame"));assertTrue(f.texture(f.s).commit()>0);
   assertNull(f.get(f.s,"cachedFrame"));assertFalse(player(f,f.s).getPlayWhenReady());
  }
 }
 @Test public void textureRecoveryIgnoresUpdatedReplacedRetiredAndReleasedSlots()throws Exception{
  for(String mode:new String[]{"updated","replaced","retired","released","hidden","background","paused","playing","buffering"})try(MissingUpdate f=new MissingUpdate()){
   f.rendered();idle(20);
   switch(mode){
    case "paused": f.set(f.s,"autoplay",false);break;
    case "playing": f.playing=true;break;
    case "buffering": f.playback=androidx.media3.common.Player.STATE_BUFFERING;break;
    case "updated": f.set(f.s,"hasUpdatedFrame",true);break;
    case "replaced": f.set(f.s,"generation",93L);break;
    case "retired": f.invoke(f.s,"retire");break;
    case "released": f.invoke(f.s,"resetPlayer");break;
    case "hidden": f.texture(f.s).attached=false;break;
    case "background": f.set(f.s,"backgroundPlayback",true);f.service.lifecycle(false);break;
    default: throw new AssertionError();
   }
   idle(1100);assertEquals(mode,0,f.restarts);if(!mode.equals("released"))assertEquals(mode,0,f.stops);
  }
 }
 @Test public void detachedRetainedSessionRetriesHandoffAndResumesOnForeground()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"resume");f.set(s,"backgroundPlayback",true);
   f.service.lifecycle(false);idle(0);assertSame(s,f.slots.get("current"));f.texture(s).attached=false;
   f.invoke(s,"confirmGeometry");f.invoke(s,"finishDecodedFrame");idle(0);
   assertNull("synchronous completion must clear the returned handle",f.get(s,"frameCompletionCancel"));assertNotNull(f.get(s,"frameCompletionRetry"));
   f.texture(s).attached=true;f.service.lifecycle(true);idle(17);assertEquals(1,f.texture(s).commit());assertTrue(f.ready(s));
   idle(33);assertEquals(1,f.texture(s).commit());assertNull(f.get(s,"cachedFrame"));assertNull(f.get(s,"keyframeView"));assertTrue(player(f,s).getPlayWhenReady());
   assertNull(f.get(s,"frameCompletionCancel"));assertNull(f.get(s,"frameCompletionRetry"));
  }
 }
 @Test public void asynchronousTimeoutRetriesWithoutDiscardingSafeCachedPixels()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"timeout");f.invoke(s,"finishDecodedFrame");idle(250);
   assertNotNull(f.get(s,"cachedFrame"));assertFalse(player(f,s).getPlayWhenReady());assertNull(f.get(s,"frameCompletionCancel"));assertNotNull(f.get(s,"frameCompletionRetry"));
   idle(50);assertEquals(1,f.texture(s).commit());assertNull(f.get(s,"cachedFrame"));assertTrue(player(f,s).getPlayWhenReady());
  }
 }
 @Test public void queuedOldGenerationReceiptCannotClearNewHandoff()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"old-generation");f.invoke(s,"finishDecodedFrame");queueCompletedPaint(f.texture(s));
   f.invoke(s,"resetPlayer");ExoPlayer fresh=new ExoPlayer.Builder(f.context).build();field(fresh.getClass(),"videoSize").set(fresh,new VideoSize(320,180));f.set(s,"player",fresh);f.set(s,"hasRenderedFirstFrame",true);f.set(s,"hasUpdatedFrame",true);
   cached(f,s,"new-generation");f.invoke(s,"finishDecodedFrame");Object pending=f.get(s,"frameCompletionCancel");idle(0);
   assertSame("old posted completion cannot erase the new handle",pending,f.get(s,"frameCompletionCancel"));assertNotNull(f.get(s,"cachedFrame"));assertFalse(fresh.getPlayWhenReady());
   assertEquals(1,f.texture(s).commit());assertNull(f.get(s,"cachedFrame"));assertTrue(fresh.getPlayWhenReady());
  }
 }
 @Test public void queuedOldTextureReceiptCannotClearReplacementHandoff()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"texture");Texture old=f.texture(s);f.invoke(s,"finishDecodedFrame");queueCompletedPaint(old);
   f.parent.removeView(old);f.set(s,"videoView",null);Method attach=f.type.getDeclaredMethod("attachViews",ViewGroup.class);attach.setAccessible(true);attach.invoke(s,f.parent);
   f.parent.removeView((View)f.get(s,"videoView"));Texture replacement=new Texture(f.context);f.parent.addView(replacement,new FrameLayout.LayoutParams(466,466));replacement.layout(0,0,466,466);f.set(s,"videoView",replacement);f.set(s,"hasUpdatedFrame",true);
   f.invoke(s,"finishDecodedFrame");Object pending=f.get(s,"frameCompletionCancel");idle(0);
   assertSame(pending,f.get(s,"frameCompletionCancel"));assertNotNull(f.get(s,"cachedFrame"));assertFalse(player(f,s).getPlayWhenReady());
   assertEquals(1,replacement.commit());assertNull(f.get(s,"cachedFrame"));assertTrue(player(f,s).getPlayWhenReady());
  }
 }
 @Test public void cancelledReceiptCannotClearANewWaitOnTheSameTexture()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"same-texture");f.invoke(s,"finishDecodedFrame");queueCompletedPaint(f.texture(s));
   f.invoke(s,"cancelFrameCompletion");f.invoke(s,"finishDecodedFrame");Object pending=f.get(s,"frameCompletionCancel");idle(0);
   assertSame(pending,f.get(s,"frameCompletionCancel"));assertNotNull(f.get(s,"cachedFrame"));assertFalse(player(f,s).getPlayWhenReady());
   assertEquals(1,f.texture(s).commit());assertNull(f.get(s,"cachedFrame"));assertTrue(player(f,s).getPlayWhenReady());
  }
 }
 @Test public void resetRemovesScheduledRetryAndCannotRestartAReleasedPlayer()throws Exception{
  try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"reset");f.texture(s).attached=false;f.invoke(s,"finishDecodedFrame");idle(0);assertNotNull(f.get(s,"frameCompletionRetry"));
   f.invoke(s,"resetPlayer");f.texture(s).attached=true;idle(1500);
   assertNull(f.get(s,"frameCompletionCancel"));assertNull(f.get(s,"frameCompletionRetry"));assertNull(f.get(s,"cachedFrame"));assertNull(f.get(s,"player"));assertEquals(0,f.texture(s).commit());
  }
 }
 @Test public void successfulHandoffPreservesAutoplayAndBackgroundPermission()throws Exception{
  for(boolean autoplay:new boolean[]{false,true})for(boolean background:new boolean[]{false,true})try(Fixture f=new Fixture()){
   Object s=f.slot("current",false);cached(f,s,"permission");f.set(s,"autoplay",autoplay);f.set(s,"backgroundPlayback",background);f.service.lifecycle(false);idle(0);
   f.invoke(s,"finishDecodedFrame");assertEquals(1,f.texture(s).commit());assertNull(f.get(s,"cachedFrame"));assertEquals(autoplay&&background,player(f,s).getPlayWhenReady());
  }
 }
}
