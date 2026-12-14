#define _GNU_SOURCE
#include <signal.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <unistd.h>
#include <string.h>
#include <sqlite3.h>

#include "lwan.h"
#include "lwan-mod-serve-files.h"

/* One connection in serialized mode: SQLite does the locking across lwan threads. */
static sqlite3 *db;

/* Formats are bwip-js symbology ids: everything the frontend's scanner can read. */
#define CARDS_COLUMNS                                                          \
    "(id INTEGER PRIMARY KEY,"                                                 \
    "  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(trim(name)) > 0)," \
    "  code TEXT NOT NULL CHECK (typeof(code) = 'text' AND length(trim(code)) > 0)," \
    "  format TEXT NOT NULL CHECK (format IN ('qrcode','code128','code39',"   \
    "    'code93','ean13','ean8','upca','upce','interleaved2of5',"            \
    "    'rationalizedCodabar','pdf417','datamatrix','azteccode')),"           \
    "  notes TEXT NOT NULL DEFAULT '',"                                        \
    "  created_at TEXT NOT NULL DEFAULT (datetime('now')))"

static const char *const schema = "PRAGMA journal_mode=WAL;"
                                  "CREATE TABLE IF NOT EXISTS cards " CARDS_COLUMNS ";";

/* user_version 0 -> 1: rebuild the table to widen the format CHECK, keeping rows. */
static const char *const migrate_v1 =
    "BEGIN;"
    "CREATE TABLE cards_v1 " CARDS_COLUMNS ";"
    "INSERT INTO cards_v1 SELECT id, name, code, format, notes, created_at FROM cards;"
    "DROP TABLE cards;"
    "ALTER TABLE cards_v1 RENAME TO cards;"
    "PRAGMA user_version = 1;"
    "COMMIT;";

#define CARD_JSON \
    "json_object('id',id,'name',name,'code',code,'format',format,'notes',notes)"

/* Bodies are parsed by SQLite's JSON functions; CHECK constraints validate them. */
static const char *const sql_list =
    "SELECT coalesce(json_group_array(json(c)),'[]') FROM (SELECT " CARD_JSON
    " AS c FROM cards ORDER BY name COLLATE NOCASE)";
static const char *const sql_create =
    "INSERT INTO cards (name, code, format, notes) VALUES ("
    " json_extract(?1,'$.name'), json_extract(?1,'$.code'),"
    " json_extract(?1,'$.format'), coalesce(json_extract(?1,'$.notes'),''))"
    " RETURNING " CARD_JSON;
static const char *const sql_update =
    "UPDATE cards SET name = json_extract(?1,'$.name'),"
    " code = json_extract(?1,'$.code'), format = json_extract(?1,'$.format'),"
    " notes = coalesce(json_extract(?1,'$.notes'),'') WHERE id = ?2"
    " RETURNING " CARD_JSON;
static const char *const sql_delete = "DELETE FROM cards WHERE id = ?2";

/* Runs one statement. ?1 = request body, ?2 = card id. A returned text row
 * goes to the response as JSON. */
static enum lwan_http_status run(struct lwan_request *request,
                                 struct lwan_response *response,
                                 const char *sql,
                                 sqlite3_int64 id,
                                 enum lwan_http_status ok)
{
    sqlite3_stmt *stmt;
    enum lwan_http_status status;

    if (sqlite3_prepare_v2(db, sql, -1, &stmt, NULL) != SQLITE_OK)
        return HTTP_INTERNAL_ERROR;

    if (strstr(sql, "?1")) {
        const struct lwan_value *body = lwan_request_get_request_body(request);
        if (!body || !body->len || body->len > INT32_MAX) {
            sqlite3_finalize(stmt);
            return HTTP_BAD_REQUEST;
        }
        sqlite3_bind_text(stmt, 1, body->value, (int)body->len,
                          SQLITE_TRANSIENT);
    }
    if (strstr(sql, "?2"))
        sqlite3_bind_int64(stmt, 2, id);

    switch (sqlite3_step(stmt)) {
    case SQLITE_ROW:
        response->mime_type = "application/json";
        lwan_strbuf_set(response->buffer,
                        (const char *)sqlite3_column_text(stmt, 0),
                        (size_t)sqlite3_column_bytes(stmt, 0));
        status = ok;
        break;
    case SQLITE_DONE:
        /* No row back: DELETE succeeded, or UPDATE matched nothing. */
        status = sqlite3_changes(db) ? ok : HTTP_NOT_FOUND;
        break;
    case SQLITE_CONSTRAINT:
        /* 422 tells the client the card number is already saved (lwan v0.7 has no 409). */
        status = sqlite3_extended_errcode(db) == SQLITE_CONSTRAINT_UNIQUE ? HTTP_UNPROCESSABLE_CONTENT
                                                                          : HTTP_BAD_REQUEST;
        break;
    default:
        /* Malformed JSON surfaces here as SQLITE_ERROR. */
        status = sqlite3_errcode(db) == SQLITE_ERROR ? HTTP_BAD_REQUEST
                                                       : HTTP_INTERNAL_ERROR;
    }

    sqlite3_finalize(stmt);
    return status;
}

/* Mounted at /api/cards: request->url is what follows the prefix. */
static enum lwan_http_status cards(struct lwan_request *request,
                                   struct lwan_response *response,
                                   void *data __attribute__((unused)))
{
    static const struct lwan_key_value no_store[] = {
        {"Cache-Control", "no-store"},
        {},
    };
    enum lwan_request_flags method = lwan_request_get_method(request);

    /* lwan stamps a one-week Expires by default; the card list must never be cached. */
    request->flags |= RESPONSE_NO_EXPIRES;
    response->headers = no_store;

    if (!request->url.len) {
        if (method == REQUEST_METHOD_GET)
            return run(request, response, sql_list, 0, HTTP_OK);
        if (method == REQUEST_METHOD_POST)
            return run(request, response, sql_create, 0, HTTP_OK);
        return HTTP_NOT_ALLOWED;
    }

    char *end;
    long long id = strtoll(request->url.value, &end, 10);
    if (*end || id <= 0)
        return HTTP_NOT_FOUND;

    if (method == REQUEST_METHOD_PUT)
        return run(request, response, sql_update, id, HTTP_OK);
    if (method == REQUEST_METHOD_DELETE) {
        enum lwan_http_status s = run(request, response, sql_delete, id, HTTP_OK);
        if (s == HTTP_OK)
            lwan_strbuf_set_static(response->buffer, "{}", 2);
        response->mime_type = "application/json";
        return s;
    }
    return HTTP_NOT_ALLOWED;
}

static const char *env_or(const char *name, const char *fallback)
{
    const char *v = getenv(name);
    return v && *v ? v : fallback;
}

/* As PID 1 in a container SIGTERM would be ignored and `docker stop` would wait 10 s.
 * Exiting at once is safe: SQLite commits are atomic, so no write is ever half done. */
static void on_sigterm(int sig)
{
    (void)sig;
    _exit(0);
}

int main(void)
{
    const char *db_path = env_or("DB_PATH", "loyalty.db");

    if (sqlite3_open_v2(db_path, &db,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE |
                            SQLITE_OPEN_FULLMUTEX,
                        NULL) != SQLITE_OK ||
        sqlite3_exec(db, schema, NULL, NULL, NULL) != SQLITE_OK) {
        lwan_status_critical("Cannot open database %s: %s", db_path,
                             sqlite3_errmsg(db));
    }

    sqlite3_stmt *version;
    sqlite3_prepare_v2(db, "PRAGMA user_version", -1, &version, NULL);
    int user_version = sqlite3_step(version) == SQLITE_ROW ? sqlite3_column_int(version, 0) : -1;
    sqlite3_finalize(version);
    if (user_version == 0 && sqlite3_exec(db, migrate_v1, NULL, NULL, NULL) != SQLITE_OK) {
        sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
        lwan_status_critical("Cannot migrate database %s: %s", db_path,
                             sqlite3_errmsg(db));
    }
    /* After the migration, which rebuilds the table. Fails only if duplicates already exist. */
    if (sqlite3_exec(db, "CREATE UNIQUE INDEX IF NOT EXISTS cards_code ON cards(trim(code))",
                     NULL, NULL, NULL) != SQLITE_OK) {
        lwan_status_critical("Database %s has two cards with the same number; delete one: %s",
                             db_path, sqlite3_errmsg(db));
    }
    sqlite3_busy_timeout(db, 5000);

    struct lwan_config config = *lwan_get_default_config();
    config.listener = (char *)env_or("LISTEN", "localhost:8080");
    /* Revalidate static files (Last-Modified) so a rebuilt frontend shows up at once. */
    config.expires = 0;
    /* One worker: lwan v0.7 (and master) corrupts its per-thread timer wheels when
     * browsers hold keep-alive connections across threads, then segfaults.
     * shortcut: single-threaded is plenty for a personal app; revisit on an lwan fix. */
    config.n_threads = 1;

    const struct lwan_url_map map[] = {
        {.prefix = "/api/cards", .handler = cards,
         .flags = HANDLER_EXPECTS_BODY_DATA},
        {.prefix = "/",
         SERVE_FILES_SETTINGS(env_or("WEB_ROOT", "../web/dist"), "index.html",
                              false)},
        {},
    };

    struct lwan l;
    /* lwan allocates one connection slot per possible file descriptor; with the
     * common 1M limit that is 32 MB of RAM. 256 covers a few phones' connections
     * plus the database and the ~80 static files lwan may hold open while serving.
     * shortcut: a hard cap; raise it if many devices ever use the app at once. */
    setrlimit(RLIMIT_NOFILE, &(struct rlimit){.rlim_cur = 256, .rlim_max = 256});
    lwan_init_with_config(&l, &config);
    lwan_set_url_map(&l, map);
    signal(SIGTERM, on_sigterm);
    lwan_main_loop(&l);
    lwan_shutdown(&l);
    sqlite3_close(db);
    return 0;
}
