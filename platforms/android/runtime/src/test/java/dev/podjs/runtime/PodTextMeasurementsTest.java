package dev.podjs.runtime;

import static org.junit.Assert.*;
import android.content.Context;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk=30)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public class PodTextMeasurementsTest {
    private final Context context=RuntimeEnvironment.getApplication();

    private JSONObject args(String value) throws Exception {
        return new JSONObject().put("text",value).put("fontSizePx",32.5)
                .put("fontWeight",650).put("italic",true).put("letterSpacingEm",0.04);
    }
    private JSONObject measure(JSONObject args) throws Exception {
        return PodTextLayoutServices.measure(context,args,new CancellationSignal());
    }
    @Test public void everySampleMatchesAnIndependentMeasurement() throws Exception {
        JSONArray samples=new JSONArray();
        for(String text:new String[]{"","ff","office","fi","👨‍👧‍👧","中英文","A\u0301 B","قراءة","ff"})
            samples.put(text);
        for(String motion:new String[]{"subpixel","static","animated"}) {
            JSONObject inputs=args("第一行").put("textMotion",motion);
            JSONObject one=measure(inputs);
            assertFalse(one.has("sampleWidthsPx"));
            JSONObject batch=measure(inputs.put("samples",samples));
            assertEquals(one.getDouble("widthPx"),batch.getDouble("widthPx"),0);
            JSONArray results=batch.getJSONArray("sampleWidthsPx");
            assertEquals(samples.length(),results.length());
            for(int i=0;i<samples.length();i++) {
                JSONObject separate=measure(args(samples.getString(i)).put("textMotion",motion));
                assertEquals(separate.getDouble("widthPx"),results.getDouble(i),0);
            }
        }
    }
    @Test public void sampleWorkIsBoundedAndCancellable() throws Exception {
        JSONArray max=new JSONArray();
        String line=new String(new char[128]).replace('\0','字');
        for(int i=0;i<32;i++)max.put(line);
        assertEquals(32,measure(args("test").put("samples",max)).getJSONArray("sampleWidthsPx").length());
        JSONArray tooLong=new JSONArray(max.toString()).put(0,line+"x");
        for(Object bad:new Object[]{tooLong,max.put(""),new JSONArray().put(123),new JSONObject()}) {
            try {measure(args("text").put("samples",bad));fail("invalid batch accepted");}
            catch(IllegalArgumentException expected) { /* The host rejects, never truncates. */ }
        }
        CancellationSignal cancelled=new CancellationSignal();cancelled.cancel();
        try {
            PodTextLayoutServices.measure(context,args("text").put("samples",new JSONArray().put("a")),cancelled);
            fail("cancelled request completed");
        } catch(OperationCanceledException expected) { /* Same contract as single measurement. */ }
    }
}
