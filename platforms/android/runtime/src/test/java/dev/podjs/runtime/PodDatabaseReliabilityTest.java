package dev.podjs.runtime;

import android.database.sqlite.SQLiteDatabase;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowLog;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30)
public class PodDatabaseReliabilityTest {
    @Rule public TemporaryFolder directory = new TemporaryFolder();

    @Test public void corruptionCallbackPreservesDatabaseFamily() throws Exception {
        File file = new File(directory.getRoot(), "user.sqlite");
        try (SQLiteDatabase db = SQLiteDatabase.openOrCreateDatabase(file.getPath(), null,
                PodDatabaseErrorHandler.INSTANCE)) {
            db.execSQL("CREATE TABLE fixture (id INTEGER)");
            Map<Path, byte[]> family = new HashMap<>();
            family.put(file.toPath(), Files.readAllBytes(file.toPath()));
            for (String suffix : new String[]{"-wal", "-shm", "-journal"}) {
                byte[] contents = suffix.getBytes(java.nio.charset.StandardCharsets.UTF_8);
                Path sidecar = new File(directory.getRoot(), file.getName() + suffix).toPath();
                Files.write(sidecar, contents);
                family.put(sidecar, contents);
            }
            PodDatabaseErrorHandler.INSTANCE.onCorruption(db);
            for (Map.Entry<Path, byte[]> member : family.entrySet()) {
                assertArrayEquals(member.getValue(), Files.readAllBytes(member.getKey()));
            }
        }
    }

    @Test public void memoryTrimFailureStaysOnTheWorker() throws Exception {
        SQLiteDatabase closed = SQLiteDatabase.openOrCreateDatabase(
                new File(directory.getRoot(), "closed.sqlite").getPath(), null,
                PodDatabaseErrorHandler.INSTANCE);
        closed.close();
        assertThrows(IllegalStateException.class, closed::inTransaction);
        PodServices.shrinkSqlMemory(closed);
        assertTrue(ShadowLog.getLogsForTag("PodJSSQL").stream()
                .anyMatch(entry -> "SQLite memory trim unavailable".equals(entry.msg)));
    }
}
