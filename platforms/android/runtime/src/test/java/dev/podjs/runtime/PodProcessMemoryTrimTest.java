package dev.podjs.runtime;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.content.ComponentCallbacks2;
import android.os.Looper;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
public class PodProcessMemoryTrimTest {
    @Test public void systemCallbacksCloseAdmissionAndCancelQueuedWorkBeforeReturning(){
        PodProcessMemoryBudget budget=new PodProcessMemoryBudget(128_000_000,false,null,null);
        ReflectionHelpers.setStaticField(PodProcessMemoryBudget.class,"instance",budget);
        List<Integer> levels=new ArrayList<>();
        Runnable unsubscribe=PodProcessMemoryBudget.observe(level->{
            if(level==3){
                assertFalse(PodProcessMemoryBudget.admitBackground());
                assertTrue(PodProcessMemoryBudget.deferBackground());
            }
            levels.add(level);
        });
        try(HostWorkPriority.Ticket background=HostWorkPriority.DEVICE.reserve(true);
            HostWorkPriority.Ticket foreground=HostWorkPriority.DEVICE.reserve(false)){
            budget.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE);
            assertTrue(levels.isEmpty());
            budget.publishSample(0,0);
            budget.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW);
            assertEquals(List.of(3),levels);
            assertFalse(background.tryEnter());
            assertTrue(foreground.tryEnter());
            shadowOf(Looper.getMainLooper()).idle();
            assertTrue(PodProcessMemoryBudget.deferBackground());

            budget.onLowMemory();
            assertEquals(List.of(3,3),levels);
            budget.publishSample(0,2);
            shadowOf(Looper.getMainLooper()).idle();
            assertFalse(PodProcessMemoryBudget.systemUnderPressure());
            assertEquals(List.of(3,3,0),levels);
            foreground.close();
            assertFalse(background.tryEnter());
            try(HostWorkPriority.Ticket fresh=HostWorkPriority.DEVICE.reserve(true)){
                assertTrue(fresh.tryEnter());
            }

            budget.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND);
            assertTrue(PodProcessMemoryBudget.deferBackground());
            assertEquals(List.of(3,3,0,3),levels);
        }finally{
            unsubscribe.run();
            ReflectionHelpers.setStaticField(PodProcessMemoryBudget.class,"instance",null);
        }
    }
}
