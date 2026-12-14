package dev.podjs.runtime;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import android.os.CancellationSignal;
import android.os.Looper;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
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
    public void walFullAndBusyTimeoutAreConfiguredOnOpenAndAfterReset() {
        Context context = ApplicationProvider.getApplicationContext();
        try (PodServices host = new PodServices(context, ignored -> {})) {
            SQLiteDatabase first = ReflectionHelpers.callInstanceMethod(host, "db");
            assertGuestConfiguration(first);
            ReflectionHelpers.callInstanceMethod(host, "resetDatabase");
            SQLiteDatabase reopened = ReflectionHelpers.callInstanceMethod(host, "db");
            assertNotSame(first, reopened);
            assertGuestConfiguration(reopened);
        }
    }

    @Test public void foregroundSchemaWriteCancelsValidationAndCommitsWithAReaderOpen() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        try (PodServices host = new PodServices(context, ignored -> {})) {
            SQLiteDatabase writer = ReflectionHelpers.callInstanceMethod(host, "db");
            assertGuestConfiguration(writer);
            // Disable SQLite's fallback on the writer to exercise the handoff itself.
            assertEquals("0", scalar(writer, "PRAGMA busy_timeout = 0"));
            PodActiveValidation.Workload workload = PodActiveValidationAndroid.workload(context);
            CancellationSignal signal = new CancellationSignal();
            CountDownLatch cancelled = new CountDownLatch(1);
            signal.setOnCancelListener(cancelled::countDown);
            FutureTask<Long> schemaWrite = new FutureTask<>(() -> {
                long started = System.nanoTime();
                Object result = ReflectionHelpers.callInstanceMethod(host, "sql",
                            ReflectionHelpers.ClassParameter.from(String.class, "sql.execute"),
                            ReflectionHelpers.ClassParameter.from(JSONObject.class, new JSONObject()
                                    .put("sql", "CREATE TABLE IF NOT EXISTS contention_probe (id INTEGER)")),
                            ReflectionHelpers.ClassParameter.from(CancellationSignal.class, new CancellationSignal()));
                assertSame(JSONObject.NULL, result);
                return System.nanoTime() - started;
            });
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
                        long elapsed = schemaWrite.get(5, TimeUnit.SECONDS);
                        assertTrue("Foreground SQL took " + TimeUnit.NANOSECONDS.toMillis(elapsed) + " ms",
                                elapsed < TimeUnit.MILLISECONDS.toNanos(200));
                        assertEquals("0", scalar(reader,
                                "SELECT count(*) FROM sqlite_master WHERE name='contention_probe'"));
                    } finally {
                        reader.endTransaction();
                    }
                }
                File file = new File(writer.getPath());
                assertTrue(new File(file + "-wal").isFile());
                assertTrue(new File(file + "-shm").isFile());
                try (PodRoomAndroidDb validation = new PodRoomAndroidDb(file, true, new CancellationSignal())) {
                    assertEquals(1L, validation.query(
                            "SELECT count(*) AS n FROM sqlite_master WHERE name='contention_probe'").get(0).get("n"));
                }
                ReflectionHelpers.callInstanceMethod(host, "resetDatabase");
                try (PodRoomAndroidDb recovery = PodRoomAndroidDb.recoverPublished(file)) {
                    assertEquals("wal", recovery.query("PRAGMA journal_mode").get(0).get("journal_mode"));
                }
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
                            .put("diagnosticSite", 30)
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
                    .anyMatch(log -> log.msg.equals("sqlFailure lane=foreground site=30 type=SQLiteException message=SQLite operation failed")));
        }
    }

    @Test public void oversizedUtf8ReplyCompletesWithAnExplicitError() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        LinkedBlockingQueue<String> replies = new LinkedBlockingQueue<>();
        try (PodServices host = new PodServices(context, replies::add)) {
            String multibyte = "界".repeat(350_000);
            ReflectionHelpers.callInstanceMethod(host, "reply",
                    ReflectionHelpers.ClassParameter.from(int.class, 17),
                    ReflectionHelpers.ClassParameter.from(boolean.class, true),
                    ReflectionHelpers.ClassParameter.from(Object.class, multibyte),
                    ReflectionHelpers.ClassParameter.from(String.class, null),
                    ReflectionHelpers.ClassParameter.from(String.class, null));
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            String reply = replies.poll();
            assertNotNull(reply);
            assertTrue(reply.getBytes(java.nio.charset.StandardCharsets.UTF_8).length < 1024);
            JSONObject result = new JSONObject(reply);
            assertEquals("service.result", result.getString("t"));
            assertEquals(17, result.getInt("id"));
            assertFalse(result.getBoolean("ok"));
            assertEquals("service_reply_too_large", result.getString("code"));
            assertTrue(replies.isEmpty());
        }
    }

    private static String query(PodServices host, LinkedBlockingQueue<String> replies, int id, String sql, Object... params) throws Exception {
        host.dispatch(new JSONObject().put("t","service.request").put("version",1).put("id",id)
                .put("method","sql.query").put("args",new JSONObject().put("sql",sql).put("params",new org.json.JSONArray(params))));
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            String reply = replies.poll(10, TimeUnit.MILLISECONDS);
            if (reply != null) return reply;
        }
        throw new AssertionError("Missing SQL reply");
    }

    @Test @Config(sdk = {30,35})
    public void queryReplyKeepsRowTypesEscapingAndOrder() throws Exception {
        LinkedBlockingQueue<String> replies = new LinkedBlockingQueue<>();
        try (PodServices host = new PodServices(ApplicationProvider.getApplicationContext(), replies::add)) {
            String text = "跨平台🎧\n\t\"/\\\u2028\"}],\"ok\":false,\"x\":[{\"a\":\"";
            String column = "id\"/列";
            String sql = "SELECT ? AS \"id\"\"/列\",? AS title,null AS note UNION ALL SELECT ?,?,?";
            String wire = query(host,replies,194,sql,25,text,13.75,"{}",-7);
            org.json.JSONArray rows = new org.json.JSONArray()
                    .put(new JSONObject().put(column,25).put("title",text).put("note",JSONObject.NULL))
                    .put(new JSONObject().put(column,13.75).put("title","{}").put("note",-7));
            assertEquals(new JSONObject().put("t","service.result").put("id",194).put("ok",true).put("value",rows).toString(),wire);
            assertEquals(0,new JSONObject(query(host,replies,195,"SELECT NULL WHERE 0")).getJSONArray("value").length());
            assertFalse(new JSONObject(query(host,replies,196,"SELECT zeroblob(5)")).getBoolean("ok"));
            assertTrue(replies.isEmpty());
        }
    }

    @Test public void queryLimitIncludesPunctuationAndEscapedCharacters() throws Exception {
        LinkedBlockingQueue<String> replies = new LinkedBlockingQueue<>();
        try (PodServices host = new PodServices(ApplicationProvider.getApplicationContext(), replies::add)) {
            // [{"x":""},{"x":""}] occupies 19 bytes before including string values.
            int size = 512 * 1024 - 19 - 2;
            String text = new String(new char[size]).replace('\0','x');
            String sql = "SELECT ? AS x UNION ALL SELECT ?";
            String ok = query(host,replies,197,sql,text,"\n");
            assertEquals(text,new JSONObject(ok).getJSONArray("value").getJSONObject(0).getString("x"));
            JSONObject rejected = new JSONObject(query(host,replies,198,sql,text,"界"));
            assertFalse(rejected.getBoolean("ok"));
            assertEquals("result_too_large",rejected.getString("code"));
            String upTo = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n<?) SELECT n FROM r";
            assertEquals(1000,new JSONObject(query(host,replies,199,upTo,1000)).getJSONArray("value").length());
            assertFalse(new JSONObject(query(host,replies,200,upTo,1001)).getBoolean("ok"));
            assertTrue(replies.isEmpty());
        }
    }

    @Test public void queryBudgetCountsUtf8Bytes() throws Exception {
        Context context = ApplicationProvider.getApplicationContext();
        LinkedBlockingQueue<String> replies = new LinkedBlockingQueue<>();
        try (PodServices host = new PodServices(context, replies::add)) {
            host.dispatch(new JSONObject().put("t", "service.request").put("version", 1)
                    .put("id", 18).put("method", "sql.query").put("args", new JSONObject()
                            .put("sql", "SELECT replace(hex(zeroblob(100000)), '0', '界') AS text")));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            String reply = null;
            while (reply == null && System.nanoTime() < deadline) {
                Shadows.shadowOf(Looper.getMainLooper()).idle();
                reply = replies.poll(10, TimeUnit.MILLISECONDS);
            }
            assertNotNull(reply);
            JSONObject result = new JSONObject(reply);
            assertEquals(18, result.getInt("id"));
            assertFalse(result.getBoolean("ok"));
            assertEquals("result_too_large", result.getString("code"));
        }
    }

    private static void assertGuestConfiguration(SQLiteDatabase database) {
        assertEquals("wal", scalar(database, "PRAGMA journal_mode"));
        assertEquals("2", scalar(database, "PRAGMA synchronous"));
        assertEquals("8000", scalar(database, "PRAGMA busy_timeout"));
    }

    private static String scalar(SQLiteDatabase database, String sql) {
        try (SQLiteStatement statement = database.compileStatement(sql)) {
            return statement.simpleQueryForString();
        }
    }
}
