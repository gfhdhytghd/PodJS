package dev.podjs.runtime;

import java.io.*;
import java.util.Properties;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

/** Receipt-bound history. No guest data is read here; only a bounded record is durable.
 * The later deadline wins: updates cannot bypass the seven-day global interval. */
final class PodActiveValidation {
    static final long INTERVAL=7L*24*60*60*1000;
    interface Check { void run() throws Exception; }
    private final long version;
    private final LongSupplier clock;
    PodActiveValidation(long version,LongSupplier clock){this.version=version;this.clock=clock;}
    private static File file(File g){return new File(g,"active-validation.properties");}
    private Properties read(File g,String receipt)throws IOException {
        File f=file(g);
        if(f.exists()&&(f.length()==0||f.length()>4096))throw new IOException("active_validation_record_invalid");
        Properties p=PodTakeoverCoordinator.read(f);
        if(!p.isEmpty()&&(!"1".equals(p.getProperty("protocol"))||!receipt.equals(p.getProperty("receipt"))))
            throw new IOException("active_validation_record_invalid");
        if(!p.isEmpty()&&!("PASS".equals(p.getProperty("result"))||"FAIL".equals(p.getProperty("result"))))
            throw new IOException("active_validation_record_invalid");
        if(!p.isEmpty()){number(p,"checkedAt");number(p,"version");}
        return p;
    }
    private static long number(Properties p,String key)throws IOException {
        try{long v=Long.parseLong(p.getProperty(key));if(v<0)throw new NumberFormatException();return v;}
        catch(RuntimeException invalid){throw new IOException("active_validation_record_invalid");}
    }
    void require(File g,String receipt,Check fast)throws Exception {
        Properties p=read(g,receipt);
        if("FAIL".equals(p.getProperty("result")))throw new IOException("active_deep_validation_failed");
        // Pre-T24 ACTIVE receipts were published only after full verification.
        // Missing history is legacy verification, not a fabricated fresh PASS.
        fast.run();
    }
    boolean due(File g,String receipt)throws IOException {
        Properties p=read(g,receipt);
        if("FAIL".equals(p.getProperty("result")))return false;
        if(p.isEmpty())return true;
        long now=clock.getAsLong(),last=number(p,"checkedAt");
        // A backwards wall clock postpones work; it must not create a tight loop.
        return now>=last&&now-last>=INTERVAL;
    }
    void completed(File g,String receipt,boolean pass)throws IOException {
        Properties p=new Properties();p.setProperty("protocol","1");p.setProperty("receipt",receipt);
        p.setProperty("result",pass?"PASS":"FAIL");p.setProperty("version",Long.toString(version));
        p.setProperty("checkedAt",Long.toString(Math.max(0,clock.getAsLong())));
        PodTakeoverCoordinator.atomic(file(g),p);
    }
    boolean deep(File g,String receipt,Check check)throws Exception {
        if(!due(g,receipt))return false;
        validate(g,receipt,check);
        return true;
    }

    void validate(File g,String receipt,Check check)throws Exception {
        try {
            check.run();
        } catch (Corruption failure) {
            completed(g,receipt,false);
            throw failure;
        } catch (Yield retry) {
            throw retry;
        } catch (Exception unavailable) {
            throw new Yield(unavailable);
        }
        completed(g,receipt,true);
    }

    /** Only explicit integrity check results can establish a durable failure. */
    static final class Corruption extends IOException {
        Corruption(String reason){super(reason);}
    }

    static final class Yield extends IOException {
        Yield(){this(null);}
        Yield(Exception cause){super("active_validation_yield",cause);}
    }
    /** Keep new validation readers out while foreground SQL waits or runs. */
    static final class Workload {
        private static final long RELEASE_WAIT_MS = 200;
        private int foreground;
        private Reader reader;

        synchronized Reader read(Runnable cancel) throws Yield {
            if (foreground != 0 || reader != null) throw new Yield();
            reader = new Reader(this, cancel);
            return reader;
        }

        AutoCloseable foreground() throws InterruptedException {
            Reader active;
            boolean requestCancellation;
            synchronized (this) {
                foreground++;
                active = reader;
                requestCancellation = active != null && !active.cancelled;
                if (requestCancellation) active.cancelled = true;
            }
            try {
                // Cancellation and cleanup may both call into SQLite.
                if (requestCancellation) active.cancel.run();
                if (active != null) active.released.await(RELEASE_WAIT_MS, TimeUnit.MILLISECONDS);
                return this::leaveForeground;
            } catch (InterruptedException | RuntimeException | Error failure) {
                leaveForeground();
                throw failure;
            }
        }

        private synchronized void leaveForeground() {
            foreground--;
        }

        static final class Reader implements AutoCloseable {
            private final Workload owner;
            private final Runnable cancel;
            private final CountDownLatch released = new CountDownLatch(1);
            private volatile boolean cancelled;

            Reader(Workload owner, Runnable cancel) {
                this.owner = owner;
                this.cancel = cancel;
            }

            void check() throws Yield {
                if (cancelled) throw new Yield();
            }

            @Override public void close() {
                synchronized (owner) {
                    if (owner.reader == this) owner.reader = null;
                }
                released.countDown();
            }
        }
    }
}
