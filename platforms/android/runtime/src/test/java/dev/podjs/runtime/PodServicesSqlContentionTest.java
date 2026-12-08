package dev.podjs.runtime;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import android.os.CancellationSignal;
import android.os.Looper;
import androidx.test.core.app.ApplicationProvider;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.SQLiteMode;
import org.robolectric.shadows.ShadowLog;
import org.robolectric.util.ReflectionHelpers;

import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
public class PodServicesSqlContentionTest {
    @Test @Config(sdk = {30, 35})
    public void busyTimeoutIsConfiguredOnOpenAndAfterReset() {
        Context context = ApplicationProvider.getApplicationContext();
        try (PodServices host = new PodServices(context, ignored -> {})) {
            SQLiteDatabase first = ReflectionHelpers.callInstanceMethod(host, "db");
            assertEquals("8000", scalar(first, "PRAGMA busy_timeout"));
            ReflectionHelpers.callInstanceMethod(host, "resetDatabase");
            SQLiteDatabase reopened = ReflectionHelpers.callInstanceMethod(host, "db");
            assertNotSame(first, reopened);
            assertEquals("8000", scalar(reopened, "PRAGMA busy_timeout"));
        }
    }

    @Test public void foregroundSchemaWriteCancelsValidationAndWaitsForReadLock() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        try (PodServices host = new PodServices(context, ignored -> {})) {
            SQLiteDatabase writer = ReflectionHelpers.callInstanceMethod(host, "db");
            assertEquals("delete", scalar(writer, "PRAGMA journal_mode=DELETE"));
            // Disable SQLite's fallback on the writer to exercise the handoff itself.
            assertEquals("0", scalar(writer, "PRAGMA busy_timeout = 0"));
            PodActiveValidation.Workload workload = PodActiveValidationAndroid.workload(context);
            CancellationSignal signal = new CancellationSignal();
            CountDownLatch cancelled = new CountDownLatch(1);
            signal.setOnCancelListener(cancelled::countDown);
            FutureTask<Object> schemaWrite = new FutureTask<>(() ->
                    ReflectionHelpers.callInstanceMethod(host, "sql",
                            ReflectionHelpers.ClassParameter.from(String.class, "sql.execute"),
                            ReflectionHelpers.ClassParameter.from(JSONObject.class, new JSONObject()
                                    .put("sql", "CREATE TABLE IF NOT EXISTS contention_probe (id INTEGER)")),
                            ReflectionHelpers.ClassParameter.from(CancellationSignal.class, new CancellationSignal())));
            Thread foreground = new Thread(schemaWrite, "foreground-schema-write");
            try {
                try (PodActiveValidation.Workload.Reader validation = workload.read(signal::cancel);
                     SQLiteDatabase reader = SQLiteDatabase.openDatabase(
                             writer.getPath(), null, SQLiteDatabase.OPEN_READONLY)) {
                    reader.beginTransactionReadOnly();
                    try {
                        assertEquals("ok", scalar(reader, "PRAGMA quick_check"));
                        foreground.start();
                        assertTrue(cancelled.await(5, TimeUnit.SECONDS));
                        assertTrue(signal.isCanceled());
                        assertThrows(PodActiveValidation.Yield.class, validation::check);
                        assertThrows(TimeoutException.class, () -> schemaWrite.get(20, TimeUnit.MILLISECONDS));
                    } finally {
                        reader.endTransaction();
                    }
                }
                assertSame(JSONObject.NULL, schemaWrite.get(5, TimeUnit.SECONDS));
                assertEquals("1", scalar(writer,
                        "SELECT count(*) FROM sqlite_master WHERE name='contention_probe'"));
            } finally {
                foreground.join(5000);
            }
        }
    }

    @Test public void sqlFailureLogOmitsGuestStatement() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        LinkedBlockingQueue<String> replies = new LinkedBlockingQueue<>();
        try (PodServices host = new PodServices(context, replies::add)) {
            host.dispatch(new JSONObject().put("t", "service.request").put("version", 1)
                    .put("id", 1).put("method", "sql.execute").put("args", new JSONObject()
                            .put("sql", "INSERT INTO private_guest_probe VALUES ('private_guest_value')")));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            String reply = null;
            while (reply == null && System.nanoTime() < deadline) {
                Shadows.shadowOf(Looper.getMainLooper()).idle();
                reply = replies.poll(10, TimeUnit.MILLISECONDS);
            }
            assertNotNull(reply);
            assertFalse(new JSONObject(reply).getBoolean("ok"));
            assertTrue(ShadowLog.getLogsForTag("PodJSService").stream()
                    .anyMatch(log -> log.msg.equals("sqlFailure lane=foreground type=SQLiteException message=SQLite operation failed")));
        }
    }

    private static String scalar(SQLiteDatabase database, String sql) {
        try (SQLiteStatement statement = database.compileStatement(sql)) {
            return statement.simpleQueryForString();
        }
    }
}
