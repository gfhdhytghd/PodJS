package dev.podjs.runtime;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.CancellationSignal;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextDirectionHeuristics;
import android.text.TextPaint;
import org.json.JSONObject;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;

/** One bounded system-shaped text line, including color-font fallback, as straight RGBA. */
final class PodTextRasterServices {
    /** Allocated only for debug/PERF_TRACE service lifetimes. Counts owned text
     * bitmaps, not every Android/media bitmap in the process. */
    static final class Stats {
        private long created,recycled,live,peak,bytes,peakBytes;
        synchronized void allocate(long size){created++;live++;bytes+=size;peak=Math.max(peak,live);peakBytes=Math.max(peakBytes,bytes);}
        synchronized void recycle(long size){recycled++;live--;bytes-=size;}
        synchronized JSONObject snapshot() throws Exception {return new JSONObject().put("created",created).put("recycled",recycled).put("live",live).put("peak",peak).put("liveBytes",bytes).put("peakBytes",peakBytes);}
    }
    static final class InputGate {
        final PodRasterRing.Buffers buffers=new PodRasterRing.Buffers();
        private volatile long resumeAt;
        synchronized void touch(boolean active){
            // Input preempts the worker immediately. A stationary finger or a
            // retained native pan need not stall shaping for the entire contact.
            resumeAt=active?System.nanoTime()+4_000_000:0;
            if(!active)notifyAll();
        }
        void yieldToInput(CancellationSignal cancellation) throws InterruptedException {
            if(System.nanoTime()>=resumeAt)return;
            synchronized(this){
                for(long left;(left=resumeAt-System.nanoTime())>0;){
                    cancellation.throwIfCanceled();wait(left/1_000_000,(int)(left%1_000_000));
                }
            }
        }
    }
    private static native byte[] packLayer(int[] pixels);
    private static native byte[] indexBitmap(Bitmap bitmap,int[] representatives);
    private static byte[] indexLayer(Bitmap bitmap) {
        int[] samples=new int[256];
        byte[] packed=indexBitmap(bitmap,samples);
        if(packed==null)return null;
        int width=bitmap.getWidth();
        for(int alpha=0;alpha<256;alpha++){
            int pos=samples[alpha];if(pos<0)continue;
            int argb=bitmap.getPixel(pos%width,pos/width),at=alpha*4;
            packed[at]=(byte)(argb>>16);packed[at+1]=(byte)(argb>>8);
            packed[at+2]=(byte)argb;packed[at+3]=(byte)(argb>>24);
        }
        return packed;
    }
    static JSONObject raster(Context context, JSONObject args, CancellationSignal cancellation) throws Exception {
        return raster(context,args,cancellation,null);
    }
    static JSONObject raster(Context context,JSONObject args,CancellationSignal cancellation,PodParagraphLayout.Cache cache)throws Exception {
        return raster(context,args,cancellation,cache,null);
    }
    static JSONObject raster(Context context,JSONObject args,CancellationSignal cancellation,PodParagraphLayout.Cache cache,Stats stats)throws Exception {
        return raster(context,args,cancellation,cache,stats,null);
    }
    static JSONObject raster(Context context,JSONObject args,CancellationSignal cancellation,PodParagraphLayout.Cache cache,Stats stats,InputGate input)throws Exception {
        return render(context,args,cancellation,cache,stats,args.has("layerLines"),input);
    }

    private static void drawLine(Context context,JSONObject args,CancellationSignal cancellation,
                                 PodParagraphLayout.Cache cache,Canvas canvas,org.json.JSONArray carets)throws Exception {
        Object value=args.opt("text");
        if(!(value instanceof String))throw new IllegalArgumentException("text must be a string");
        String text=(String)value;
        if(text.length()>4096||text.indexOf('\n')>=0||text.indexOf('\r')>=0)throw new IllegalArgumentException("one text line of at most 4096 UTF-16 units required");
        int width=(int)number(args,"widthPx",1,1024,true),height=(int)number(args,"heightPx",1,1024,true);
        float baseline=(float)number(args,"baselinePx",0,height,false),size=(float)number(args,"fontSizePx",1,1024,false);
        StaticLayout layout;int sourceLine=0,sourceStart=0;
        if(args.has("paragraph")){
            if(!(args.opt("paragraph") instanceof JSONObject))throw new IllegalArgumentException("paragraph must be an object");
            JSONObject paragraph=args.getJSONObject("paragraph");
            PodParagraphLayout.Prepared prepared=PodParagraphLayout.obtain(context,paragraph,cancellation,cache);layout=prepared.layout;
            sourceLine=(int)number(paragraph,"lineIndex",0,layout.getLineCount()-1,true);sourceStart=layout.getLineStart(sourceLine);
            if(prepared.width!=width||!prepared.text.substring(sourceStart,layout.getLineVisibleEnd(sourceLine)).equals(text))throw new IllegalArgumentException("paragraph line does not match text or width");
        }else{
            TextPaint paint=PodParagraphLayout.paint(context,args);
            String align=PodParagraphLayout.choice(args,"align","left","left","center","right");
            Layout.Alignment alignment=align.equals("center")?Layout.Alignment.ALIGN_CENTER:align.equals("right")?Layout.Alignment.ALIGN_OPPOSITE:Layout.Alignment.ALIGN_NORMAL;
            layout=StaticLayout.Builder.obtain(text,0,text.length(),paint,width).setIncludePad(false)
                .setUseLineSpacingFromFallbacks(true).setTextDirection(TextDirectionHeuristics.FIRSTSTRONG_LTR)
                .setAlignment(alignment).setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE)
                .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE).setMaxLines(1).build();
        }
        canvas.clipRect(0,0,width,height);
        canvas.translate(0,baseline-layout.getLineBaseline(sourceLine));
        layout.draw(canvas);
        if(carets==null)return;
            for(int i=0;i<=text.length();i++){
                int offset=sourceStart+i;
                // An end offset belongs to the next logical line. Return this
                // line's visual edge for local hit testing and highlight spans.
                float x=offset==layout.getLineEnd(sourceLine)&&sourceLine+1<layout.getLineCount()?
                    (layout.getParagraphDirection(sourceLine)==1?layout.getLineRight(sourceLine):layout.getLineLeft(sourceLine)):layout.getPrimaryHorizontal(offset);
                carets.put(x);
            }
    }

    private static JSONObject render(Context context,JSONObject args,CancellationSignal cancellation,
                                     PodParagraphLayout.Cache cache,Stats stats,boolean layer,InputGate input)throws Exception {
        int limit=layer?512:1024;
        int width=(int)number(args,"widthPx",1,limit,true),height=(int)number(args,"heightPx",1,limit,true);
        cancellation.throwIfCanceled();
        int textureWidth=powerOfTwo(width),textureHeight=powerOfTwo(height);
        int countPixels=textureWidth*textureHeight;
        // File consumers explicitly opt in. Legacy clients still receive a
        // plain RGBA file, including if the compact scratch space is unavailable.
        boolean compact=!layer&&args.optBoolean("allowIndexed",false)
                &&textureWidth<=512&&textureHeight<=512&&countPixels>=1024&&countPixels<=65536;
        int stripeHeight=Math.min(layer?16:8,textureHeight);
        long packBytes=layer?countPixels*5L+1024:compact?countPixels+2048L:0;
        PodProcessMemoryBudget.Lease memory=PodProcessMemoryBudget.reserve(PodProcessMemoryBudget.TEXT,
                countPixels*4L+textureWidth*8L*stripeHeight+packBytes);
        if(memory==null&&!layer&&(compact||stripeHeight>1)){
            compact=false;stripeHeight=1;
            memory=PodProcessMemoryBudget.reserve(PodProcessMemoryBudget.TEXT,countPixels*4L+textureWidth*8L);
        }
        if(memory==null)throw new java.io.IOException("memory_budget_deferred");
        Bitmap bitmap;
        try{bitmap=Bitmap.createBitmap(textureWidth,textureHeight,Bitmap.Config.ARGB_8888);memory.commit();}catch(RuntimeException|Error error){memory.close();throw error;}File output=null;
        long trackedBytes=stats==null?0:bitmap.getAllocationByteCount();if(stats!=null)stats.allocate(trackedBytes);
        try {
            boolean traceLayer=layer&&android.util.Log.isLoggable("PodFramePerf",android.util.Log.DEBUG);
            long started=traceLayer?System.nanoTime():0;
            Canvas canvas=new Canvas(bitmap);
            org.json.JSONArray carets=new org.json.JSONArray();
            if(layer){
                if(input!=null)input.yieldToInput(cancellation);
                org.json.JSONArray lines=args.getJSONArray("layerLines");
                if(lines.length()<1||lines.length()>64)throw new IllegalArgumentException("invalid layer line count");
                canvas.clipRect(0,0,width,height);
                for(int i=0;i<lines.length();i++){
                    cancellation.throwIfCanceled();
                    if(input!=null)input.yieldToInput(cancellation);
                    JSONObject line=lines.getJSONObject(i);
                    canvas.save();
                    canvas.translate((float)number(line,"x",-512,512,false),(float)number(line,"y",-512,512,false));
                    drawLine(context,line,cancellation,cache,canvas,null);
                    canvas.restore();
                }
            }else drawLine(context,args,cancellation,cache,canvas,carets);
            int bufferId=layer&&input!=null&&args.has("pagerBackground")
                ?input.buffers.add(args.optInt("_pagerGeneration"),args.optInt("pagerKey"),bitmap,width,height,(int)args.optLong("pagerBackground")):0;
            long drawn=traceLayer?System.nanoTime():0;
            File root=new File(PodTakeover.filesRoot(context),"text");if(!root.isDirectory()&&!root.mkdirs())throw new java.io.IOException("text directory unavailable");
            output=File.createTempFile("line-",".rgba",root);
            int pixelFormat=3;
            byte[] indexed=null;
            if(layer||compact){
                if(layer&&input!=null)input.yieldToInput(cancellation);
                indexed=indexLayer(bitmap);
                if(android.util.Log.isLoggable("PodPaletteDiff",android.util.Log.DEBUG)&&indexed!=null){
                    int[] argb=new int[textureWidth*textureHeight];
                    bitmap.getPixels(argb,0,textureWidth,0,0,textureWidth,textureHeight);
                    if(!java.util.Arrays.equals(indexed,packLayer(argb)))throw new IllegalStateException("palette differential failed");
                }
            }
            if(indexed!=null){
                if(layer&&input!=null)input.yieldToInput(cancellation);
                try(FileOutputStream out=new FileOutputStream(output)){out.write(indexed);}
                pixelFormat=5;
            }else{
            int[] pixels=new int[textureWidth*stripeHeight];
            java.nio.ByteBuffer bytes=java.nio.ByteBuffer.allocate(pixels.length*4);
            java.nio.IntBuffer packed=bytes.asIntBuffer();
            try(BufferedOutputStream out=new BufferedOutputStream(new FileOutputStream(output))){
                for(int y=0;y<textureHeight;y+=stripeHeight){
                    cancellation.throwIfCanceled();
                    int rows=Math.min(stripeHeight,textureHeight-y),count=rows*textureWidth;
                    bitmap.getPixels(pixels,0,textureWidth,0,y,textureWidth,rows);
                    // The big-endian view writes RGBA from unpremultiplied ARGB.
                    for(int i=0;i<count;i++)pixels[i]=Integer.rotateLeft(pixels[i],8);
                    packed.position(0);
                    packed.put(pixels,0,count);
                    out.write(bytes.array(),0,count*4);
                }
            }
            }
            cancellation.throwIfCanceled();
            if(traceLayer)android.util.Log.i("PodFramePerf","rasterWorker lines="+args.getJSONArray("layerLines").length()+" drawUs="+(drawn-started)/1000+" packWriteUs="+(System.nanoTime()-drawn)/1000);
            return new JSONObject().put("bufferId",bufferId).put("psm",pixelFormat).put("carets",carets).put("path","text/"+output.getName()).put("width",textureWidth).put("height",textureHeight).put("contentWidth",width).put("contentHeight",height);
        }catch(Exception error){if(output!=null)output.delete();throw error;}finally{bitmap.recycle();memory.close();if(stats!=null)stats.recycle(trackedBytes);}
    }
    static void discard(Context context,Object value){
        if(!(value instanceof JSONObject))return;
        String path=((JSONObject)value).optString("path","");
        if(path.matches("text/line-[A-Za-z0-9_-]+\\.rgba"))new File(PodTakeover.filesRoot(context),path).delete();
    }
    private static int powerOfTwo(int n){int result=1;while(result<n)result*=2;return result;}
    private static double number(JSONObject args,String key,double min,double max,boolean integer){
        Object raw=args.opt(key);if(!(raw instanceof Number))throw new IllegalArgumentException(key+" must be a number");
        double value=((Number)raw).doubleValue();if(!Double.isFinite(value)||value<min||value>max||(integer&&value!=Math.rint(value)))throw new IllegalArgumentException("invalid "+key);return value;
    }
}
