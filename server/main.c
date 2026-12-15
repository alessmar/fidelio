/* fidelio API on Kore, built as a single binary (KORE_SINGLE_BINARY): the parent
 * process writes Kore's configuration from the environment, then forks the workers.
 * Each worker is a separate process with its own SQLite connection; if one dies,
 * the parent starts a new one. */
#include <sys/types.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sqlite3.h>

#include <kore/kore.h>
#include <kore/http.h>
#include <kore/seccomp.h>

int cards(struct http_request *);
void kore_parent_configure(int, char **);
void kore_worker_configure(void);

/* Kore reads its configuration from this buffer in single-binary mode. */
u_int8_t asset_builtin_kore_conf[4096];
u_int32_t asset_len_builtin_kore_conf;

static sqlite3 *db;
static char db_path[PATH_MAX];

/* Workers run under Kore's seccomp filter; these are the extra calls SQLite makes. */
KORE_SECCOMP_FILTER("sqlite",
    KORE_SYSCALL_ALLOW(pread64),
    KORE_SYSCALL_ALLOW(pwrite64),
    KORE_SYSCALL_ALLOW(fsync),
    KORE_SYSCALL_ALLOW(fdatasync),
    KORE_SYSCALL_ALLOW(ftruncate),
    KORE_SYSCALL_ALLOW(fchown),
    KORE_SYSCALL_ALLOW(mremap),
)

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

/* Runs one statement and sends the response. ?1 = request body, ?2 = card id.
 * A returned text row goes out as JSON; `empty` is sent when there is none. */
static void run(struct http_request *req, const char *sql, sqlite3_int64 id, const char *empty)
{
    sqlite3_stmt *stmt;
    int status;

    http_response_header(req, "content-type", "application/json");
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, NULL) != SQLITE_OK) {
        http_response(req, HTTP_STATUS_INTERNAL_ERROR, NULL, 0);
        return;
    }

    if (strstr(sql, "?1")) {
        if (req->http_body == NULL || !req->http_body->length || req->http_body->length > INT32_MAX) {
            sqlite3_finalize(stmt);
            http_response(req, HTTP_STATUS_BAD_REQUEST, NULL, 0);
            return;
        }
        sqlite3_bind_text(stmt, 1, (const char *)req->http_body->data,
                          (int)req->http_body->length, SQLITE_TRANSIENT);
    }
    if (strstr(sql, "?2"))
        sqlite3_bind_int64(stmt, 2, id);

    switch (sqlite3_step(stmt)) {
    case SQLITE_ROW:
        http_response(req, HTTP_STATUS_OK, sqlite3_column_text(stmt, 0),
                      (size_t)sqlite3_column_bytes(stmt, 0));
        sqlite3_finalize(stmt);
        return;
    case SQLITE_DONE:
        /* No row back: DELETE succeeded, or UPDATE matched nothing. */
        status = sqlite3_changes(db) ? HTTP_STATUS_OK : HTTP_STATUS_NOT_FOUND;
        break;
    case SQLITE_CONSTRAINT:
        /* 422 tells the client the card number is already saved. */
        status = sqlite3_extended_errcode(db) == SQLITE_CONSTRAINT_UNIQUE ? 422 : HTTP_STATUS_BAD_REQUEST;
        break;
    default:
        /* Malformed JSON surfaces here as SQLITE_ERROR. */
        status = sqlite3_errcode(db) == SQLITE_ERROR ? HTTP_STATUS_BAD_REQUEST : HTTP_STATUS_INTERNAL_ERROR;
    }

    sqlite3_finalize(stmt);
    if (status == HTTP_STATUS_OK && empty)
        http_response(req, status, empty, strlen(empty));
    else
        http_response(req, status, NULL, 0);
}

/* Route ^/api/cards(/.*)?$ */
int cards(struct http_request *req)
{
    const char *rest = req->path + strlen("/api/cards");

    http_response_header(req, "cache-control", "no-store");

    if (!*rest) {
        if (req->method == HTTP_METHOD_GET)
            run(req, sql_list, 0, NULL);
        else if (req->method == HTTP_METHOD_POST)
            run(req, sql_create, 0, NULL);
        else
            http_response(req, HTTP_STATUS_METHOD_NOT_ALLOWED, NULL, 0);
        return KORE_RESULT_OK;
    }

    char *end;
    long long id = strtoll(rest + 1, &end, 10);
    if (rest[1] == '\0' || *end || id <= 0)
        http_response(req, HTTP_STATUS_NOT_FOUND, NULL, 0);
    else if (req->method == HTTP_METHOD_PUT)
        run(req, sql_update, id, NULL);
    else if (req->method == HTTP_METHOD_DELETE)
        run(req, sql_delete, id, "{}");
    else
        http_response(req, HTTP_STATUS_METHOD_NOT_ALLOWED, NULL, 0);
    return KORE_RESULT_OK;
}

static const char *env_or(const char *name, const char *fallback)
{
    const char *v = getenv(name);
    return v && *v ? v : fallback;
}

/* Parent, before the workers start: create or migrate the database once, then
 * write Kore's configuration. */
void kore_parent_configure(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    const char *path = env_or("DB_PATH", "loyalty.db");

    if (sqlite3_open(path, &db) != SQLITE_OK || sqlite3_exec(db, schema, NULL, NULL, NULL) != SQLITE_OK)
        fatal("Cannot open database %s: %s", path, sqlite3_errmsg(db));

    sqlite3_stmt *version;
    sqlite3_prepare_v2(db, "PRAGMA user_version", -1, &version, NULL);
    int user_version = sqlite3_step(version) == SQLITE_ROW ? sqlite3_column_int(version, 0) : -1;
    sqlite3_finalize(version);
    if (user_version == 0 && sqlite3_exec(db, migrate_v1, NULL, NULL, NULL) != SQLITE_OK) {
        sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
        fatal("Cannot migrate database %s: %s", path, sqlite3_errmsg(db));
    }
    /* After the migration, which rebuilds the table. Fails only if duplicates already exist. */
    if (sqlite3_exec(db, "CREATE UNIQUE INDEX IF NOT EXISTS cards_code ON cards(trim(code))",
                     NULL, NULL, NULL) != SQLITE_OK)
        fatal("Database %s has two cards with the same number; delete one: %s", path, sqlite3_errmsg(db));
    sqlite3_close(db);
    db = NULL;

    /* Kore joins paths onto the workers' root, set to / below, so both must be absolute. */
    char web_root[PATH_MAX];
    if (!realpath(path, db_path))
        fatal("Cannot resolve %s", path);
    if (!realpath(env_or("WEB_ROOT", "../web/dist"), web_root))
        fatal("Cannot find the frontend in %s", env_or("WEB_ROOT", "../web/dist"));

    char listen[256];
    if (kore_strlcpy(listen, env_or("LISTEN", "localhost:8080"), sizeof(listen)) >= sizeof(listen))
        fatal("LISTEN is too long");
    char *port = strrchr(listen, ':');
    if (!port)
        fatal("LISTEN must be host:port");
    *port++ = '\0';

    int n = snprintf((char *)asset_builtin_kore_conf, sizeof(asset_builtin_kore_conf),
        "server main {\n bind %s %s\n tls no\n}\n"
        /* No chroot or user switch: the container already runs as an unprivileged user.
         * runas is only named so Kore skips a user lookup that distroless cannot do. */
        "deployment dev\n"
        "privsep worker {\n root /\n runas nobody\n skip chroot\n}\n"
        "pidfile /tmp/fidelio.pid\n"
        "workers 2\n"
        "worker_death_policy restart\n"
        "http_body_max 65536\n"
        "http_keepalive_time 15\n"
        "filemap_index index.html\n"
        /* Kore already knows html, css, js, json, png, jpg, gif and txt. */
        "http_media_type application/wasm wasm\n"
        "http_media_type application/manifest+json webmanifest\n"
        "http_media_type text/javascript mjs\n"
        "http_media_type image/svg+xml svg\n"
        "http_media_type image/x-icon ico\n"
        "http_media_type image/webp webp\n"
        "http_media_type font/woff2 woff2\n"
        "domain * {\n attach main\n"
        " route ^/api/cards(/.*)?$ {\n  handler cards\n }\n"
        " filemap / %s\n}\n",
        listen, port, web_root);
    if (n < 0 || (size_t)n >= sizeof(asset_builtin_kore_conf))
        fatal("Kore configuration does not fit");
    asset_len_builtin_kore_conf = (u_int32_t)n;
}

/* Each worker opens its own connection; WAL and the busy timeout let them share the file. */
void kore_worker_configure(void)
{
    if (sqlite3_open_v2(db_path, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK)
        fatal("Cannot open database %s: %s", db_path, sqlite3_errmsg(db));
    sqlite3_busy_timeout(db, 5000);
}
