package dev.podjs.runtime;

import android.content.Context;
import android.util.Base64;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.*;
import okio.*;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class) @Config(sdk=30)
public class PodHttpInlineResponseTest {
    private static final int LIMIT=24*1024;

    private void body(int size,int limit,int maxBytes,String mode) throws Exception {
        Context context=ApplicationProvider.getApplicationContext();
        File target=new File(PodTakeover.filesRoot(context),"inline-download-test");
        byte[] bytes=new byte[size];
        for(int i=0;i<size;i++)bytes[i]=(byte)(mode.equals("text")?'a':i*137+7);
        AtomicInteger calls=new AtomicInteger();
        PodHttpServices[] owner=new PodHttpServices[1];
        OkHttpClient client=new OkHttpClient.Builder().addInterceptor(chain->{
            int attempt=calls.incrementAndGet();
            if(mode.equals("redirect")){
                if(attempt==1){
                    assertEquals("sample",chain.request().header("Authorization"));
                    return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                        .code(302).message("fixture").header("Location","https://second.invalid/final")
                        .body(ResponseBody.create("",MediaType.get("text/plain"))).build();
                }
                assertNull(chain.request().header("Authorization"));
                assertEquals("second.invalid",chain.request().url().host());
            }
            return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(mode.equals("accepted")?503:200).message("fixture")
                .addHeader("X-Sample","value").body(new ResponseBody(){
                    final BufferedSource source=Okio.buffer(new ForwardingSource(new Buffer().write(bytes)){
                        public long read(Buffer sink,long count) throws IOException {
                            long n=super.read(sink,Math.min(count,377));
                            if(mode.equals("cancel"))owner[0].cancel(71);
                            return n;
                        }
                    });
                    public MediaType contentType(){return MediaType.get("application/octet-stream");}
                    public long contentLength(){return mode.equals("known")?size:-1;}
                    public BufferedSource source(){return source;}
                }).build();
        }).build();
        try(PodHttpServices http=new PodHttpServices(context,client)){
            owner[0]=http;
            Files.deleteIfExists(target.toPath());
            if(mode.equals("replace"))Files.write(target.toPath(),new byte[]{1});
            JSONObject args=new JSONObject().put("requestId",71).put("url","https://example.invalid/item")
                .put("path",target.getName()).put("maxBytes",maxBytes)
                .put("method",mode.equals("post")?"POST":"GET");
            if(limit>0)args.put("inlineMaxBytes",limit);
            if(mode.equals("redirect"))args.put("headers",new JSONObject().put("Authorization","sample"));
            if(mode.equals("text"))args.put("text",true);
            if(mode.equals("accepted"))args.put("acceptHttpErrors",true);
            if(mode.equals("temporary")||mode.equals("background"))args.put(mode,true);
            try{
                JSONObject value=http.execute("http.download",args);
                assertFalse(mode.equals("cancel"));assertTrue(size<=maxBytes);
                assertEquals(size,value.getInt("size"));
                assertEquals(mode.equals("accepted")?503:200,value.getInt("status"));
                assertTrue(value.getJSONObject("headers").toString().contains("value"));
                boolean direct=limit>0&&size<=Math.min(LIMIT,limit)&&!mode.equals("replace")
                    &&!mode.equals("temporary")&&!mode.equals("background")&&!mode.equals("text");
                assertEquals(mode,direct,value.has("inlineBase64"));
                assertEquals(!direct,target.isFile());
                if(direct){
                    assertArrayEquals(bytes,Base64.decode(value.getString("inlineBase64"),Base64.NO_WRAP));
                    // A late discard must not remove a later file at an unused path.
                    Files.write(target.toPath(),new byte[]{4});
                    http.discard(value);
                    assertArrayEquals(new byte[]{4},Files.readAllBytes(target.toPath()));
                }else assertArrayEquals(bytes,Files.readAllBytes(target.toPath()));
            }catch(IOException failure){
                assertTrue(mode.equals("cancel")||size>maxBytes);
                assertEquals(mode.equals("cancel")?"download_cancelled":"download_too_large",failure.getMessage());
                assertFalse(target.exists());
            }
            assertEquals(mode.equals("redirect")?2:1,calls.get());
            File[] leftovers=target.getParentFile().listFiles((dir,name)->name.startsWith(target.getName()+".download-"));
            assertNotNull(leftovers);assertEquals(0,leftovers.length);
        }finally{Files.deleteIfExists(target.toPath());}
    }

    @Test public void optInHandlesSmallChunkedBodiesWithoutAnotherRequest() throws Exception {
        body(0,LIMIT,100,"empty");body(1,LIMIT,1,"accepted");body(LIMIT,LIMIT,LIMIT,"post");
    }
    @Test public void spillsBufferedPrefixExactlyOnceAndRespectsTheRequestedAndHostLimits() throws Exception {
        body(1001,1000,5000,"spill");body(LIMIT+1,100000,50000,"cap");body(LIMIT*5,LIMIT,LIMIT*6,"long");
    }
    @Test public void legacyBackgroundReplacementAndTemporaryTargetsKeepFileSemantics() throws Exception {
        body(123,0,300,"legacy");body(123,LIMIT,300,"background");
        body(123,LIMIT,300,"replace");body(123,LIMIT,300,"temporary");
    }
    @Test public void textStaysOnDiskAndKnownLengthsRespectTheSameCap() throws Exception {
        body(1024,LIMIT,2048,"text");body(LIMIT,LIMIT,LIMIT,"known");body(LIMIT+1,LIMIT,LIMIT*2,"known");
    }
    @Test public void anInlineReplyKeepsTheRedirectHeaderPolicy() throws Exception {
        body(15,LIMIT,300,"redirect");
    }
    @Test public void cancellationAndSizeFailureNeverPublishAnInlineBodyOrFile() throws Exception {
        body(123,LIMIT,122,"oversize");body(123,LIMIT,300,"cancel");
    }
}
