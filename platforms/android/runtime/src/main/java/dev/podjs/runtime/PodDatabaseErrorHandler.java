package dev.podjs.runtime;

import android.database.DatabaseErrorHandler;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;

/** Preserve the database family for recovery when SQLite reports corruption. */
final class PodDatabaseErrorHandler implements DatabaseErrorHandler {
    static final PodDatabaseErrorHandler INSTANCE = new PodDatabaseErrorHandler();

    private PodDatabaseErrorHandler() {}

    @Override public void onCorruption(SQLiteDatabase database) {
        Log.e("PodJSSQL", "SQLite reported corruption. Database files retained.");
    }
}
