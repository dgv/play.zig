const std = @import("std");
const httpz = @import("httpz");
const zmpl = @import("zmpl");

// --- sqlite3 via explicit externs (Zig 0.17 removed @cImport) ---
const sqlite3 = opaque {};
const sqlite3_stmt = opaque {};
const sqlite3_destructor = ?*const fn (?*anyopaque) callconv(.c) void;
const SQLITE_TRANSIENT: sqlite3_destructor = @ptrFromInt(std.math.maxInt(usize));
const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;

extern fn sqlite3_open(filename: [*:0]const u8, ppDb: *?*sqlite3) c_int;
extern fn sqlite3_close(db: ?*sqlite3) c_int;
extern fn sqlite3_busy_timeout(db: ?*sqlite3, ms: c_int) c_int;
extern fn sqlite3_errstr(rc: c_int) [*:0]const u8;
extern fn sqlite3_errmsg(db: ?*sqlite3) [*:0]const u8;
extern fn sqlite3_free(ptr: ?*anyopaque) void;
extern fn sqlite3_exec(db: ?*sqlite3, sql: [*:0]const u8, callback: ?*anyopaque, arg: ?*anyopaque, errmsg: ?*?[*:0]u8) c_int;
extern fn sqlite3_prepare_v2(db: ?*sqlite3, sql: [*:0]const u8, nByte: c_int, ppStmt: *?*sqlite3_stmt, pzTail: ?*?[*:0]const u8) c_int;
extern fn sqlite3_bind_text(stmt: ?*sqlite3_stmt, idx: c_int, text: [*]const u8, n: c_int, destructor: sqlite3_destructor) c_int;
extern fn sqlite3_step(stmt: ?*sqlite3_stmt) c_int;
extern fn sqlite3_finalize(stmt: ?*sqlite3_stmt) c_int;
extern fn sqlite3_column_text(stmt: ?*sqlite3_stmt, col: c_int) ?[*]const u8;
extern fn sqlite3_column_bytes(stmt: ?*sqlite3_stmt, col: c_int) c_int;

const max_snippet_size = 64 * 1024;
const max_static_size = 150 * 1024 * 1024;
const gpa = global.allocator();
const salt = "Zig playground salt\n";
const hello =
    \\const std = @import("std");
    \\const builtin = @import("builtin");
    \\
    \\pub fn main() !void {
    \\    std.debug.print("Hello from Zig {f}", .{builtin.zig_version});
    \\}
    \\
;

var global = std.heap.DebugAllocator(.{}){};
var db_path_global: []const u8 = "snippets.db";
var gio: std.Io = undefined;

fn parseListenAddress(addr: []const u8, port: u16) httpz.Config.Address {
    if (std.mem.eql(u8, addr, "0.0.0.0")) return .all(port);
    var parts: [4]u8 = .{ 127, 0, 0, 1 };
    var it = std.mem.splitScalar(u8, addr, '.');
    var i: usize = 0;
    while (it.next()) |p| {
        if (i >= 4) break;
        parts[i] = std.fmt.parseUnsigned(u8, p, 10) catch return .localhost(port);
        i += 1;
    }
    if (i != 4) return .localhost(port);
    return .{ .ip = .{ .ip4 = .{ .bytes = parts, .port = port } } };
}

fn loadZiglings(alloc: std.mem.Allocator, zigling: []const u8) ![]const u8 {
    var names: std.ArrayList([]const u8) = .empty;
    defer names.deinit(alloc);

    var dir = std.Io.Dir.openDir(.cwd(), gio, "ziglings/exercises", .{ .iterate = true }) catch |e| switch (e) {
        error.FileNotFound => {
            std.debug.print("ziglings dir not found\n", .{});
            return "";
        },
        else => return e,
    };
    defer dir.close(gio);
    var it = dir.iterate();
    while (try it.next(gio)) |file| {
        if (file.kind != .file) {
            continue;
        }
        try names.append(alloc, try alloc.dupe(u8, file.name));
    }

    std.mem.sort([]const u8, names.items, {}, struct {
        fn lt(_: void, a: []const u8, b: []const u8) bool {
            return std.ascii.lessThanIgnoreCase(a, b);
        }
    }.lt);
    var out: std.ArrayList(u8) = .empty;
    for (names.items) |name| {
        const html = try std.fmt.allocPrint(
            alloc,
            "<option value=\"{s}\"{s}>{s}</option>",
            .{ name, if (std.mem.eql(u8, name, zigling)) " selected" else "", name },
        );
        try out.appendSlice(alloc, html);
    }
    return out.toOwnedSlice(alloc);
}

fn readWholeFile(alloc: std.mem.Allocator, path: []const u8, limit: usize) ![]u8 {
    var file = try std.Io.Dir.openFile(.cwd(), gio, path, .{});
    defer file.close(gio);
    const st = try file.stat(gio);
    const size: usize = @intCast(st.size);
    if (size > limit) return error.FileTooBig;
    var stack_buf: [8192]u8 = undefined;
    var r = file.reader(gio, &stack_buf);
    const dest = try alloc.alloc(u8, size);
    errdefer alloc.free(dest);
    try r.interface.readSliceAll(dest);
    return dest;
}

pub fn main(init: std.process.Init) !void {
    gio = init.io;
    // parse env
    const addr = init.environ_map.get("ADDR") orelse "0.0.0.0";
    const port_str = init.environ_map.get("PORT") orelse "8080";
    const port = try std.fmt.parseUnsigned(u16, port_str, 10);
    const db_path = init.environ_map.get("DB_PATH") orelse "snippets.db";
    // init db
    try initDb(db_path);
    defer closeDb();
    // server config
    const address = parseListenAddress(addr, port);
    var server = try httpz.Server(void).init(init.io, gpa, .{
        .address = address,
        .request = .{
            .max_form_count = 2,
        },
    }, {});
    // routes
    var router = try server.router(.{});
    router.get("/", edit, .{});
    router.get("/p/:snippet", edit, .{});
    router.get("/static/*", static, .{});
    // HEAD for the same assets: the frontend probes blob existence
    // (e.g. /static/wasm/zig.wasm) with HEAD before spinning up workers.
    // httpz sends headers only for HEAD responses (see res.head).
    router.head("/static/*", static, .{});
    // NOTE: /compile was removed. Run now happens in the browser via
    // zig.wasm (see static/wasm/*). Kept fmt server-side on Ast.parse.
    router.post("/fmt", fmt, .{});
    router.post("/share", share, .{});
    router.get("/metrics", metrics, .{});
    // init server
    std.log.info("listening at {s}:{d} (db: {s})", .{ addr, port, db_path });
    try server.listen();
}

fn edit(req: *httpz.Request, res: *httpz.Response) !void {
    defer std.log.info("{any} {d} {s}", .{ req.method, res.status, req.url.raw });
    // Never cache the page shell: it embeds versioned asset URLs and must
    // always reflect the running binary.
    res.header("Cache-Control", "no-cache");
    var content: []const u8 = hello;
    // /p/<snippet id>
    const snippet = req.param("snippet") orelse "";
    if (!std.mem.eql(u8, snippet, "")) {
        content = get(req.arena, snippet) catch {
            res.status = 404;
            res.body = "Snippet not found";
            return;
        };
    }
    const query = try req.query();
    const zigling = query.get("zigling") orelse "";

    var ziglings_html: []const u8 = "";
    if (!std.mem.eql(u8, zigling, "")) {
        ziglings_html = try loadZiglings(req.arena, zigling);
        const path = try std.fmt.allocPrint(req.arena, "ziglings/exercises/{s}", .{zigling});
        content = readWholeFile(req.arena, path, max_snippet_size) catch {
            res.status = 404;
            res.body = "Zigling not found";
            return;
        };
    } else {
        ziglings_html = try loadZiglings(req.arena, zigling);
    }

    var d = zmpl.Data.init(gio, res.arena);
    defer d.deinit();
    var root = try d.root(.object);
    try root.put("snippet", content);
    try root.put("ziglings", ziglings_html);
    if (zmpl.find("edit")) |template| {
        const body = try template.render(gio, &d, null, null, &.{}, .{ .layout = zmpl.find("edit") });
        res.body = try res.arena.dupe(u8, body);
        res.content_type = .HTML;
    }
}

fn static(req: *httpz.Request, res: *httpz.Response) !void {
    defer std.log.info("{any} {d} {s}", .{ req.method, res.status, req.url.path });
    // Basic path-traversal guard: all static assets live under ./static/.
    // NB: use .path (not .raw) so cache-busting "?v=N" query strings don't
    // leak into the filesystem lookup.
    if (std.mem.containsAtLeast(u8, req.url.path, 1, "..")) {
        res.status = 400;
        res.body = "Bad request";
        return;
    }
    const asset = std.fs.path.basename(req.url.path);
    const path = try std.fmt.allocPrint(req.arena, ".{s}", .{req.url.path});
    // Cache policy first so HEAD and GET agree: versioned binary blobs are
    // immutable; the .js workers/clients next to them change often and must
    // always revalidate (a stale worker under an immutable header is
    // undebuggable).
    const wasm_blob = std.mem.startsWith(u8, req.url.path, "/static/wasm/") and
        (std.mem.endsWith(u8, asset, ".wasm") or
        std.mem.endsWith(u8, asset, ".o") or
        std.mem.endsWith(u8, asset, ".tar.gz"));
    if (wasm_blob) {
        res.header("Cache-Control", "public, max-age=31536000, immutable");
    } else if (std.mem.startsWith(u8, req.url.path, "/static/")) {
        res.header("Cache-Control", "no-cache");
    }
    if (std.mem.startsWith(u8, req.url.path, "/static/wasm/")) {
        res.header("Cross-Origin-Opener-Policy", "same-origin");
    }
    if (req.method == .HEAD) {
        // Existence/size probe: headers only, no body read.
        var probe = std.Io.Dir.openFile(.cwd(), gio, path, .{}) catch {
            res.status = 404;
            res.body = "Not found";
            return;
        };
        defer probe.close(gio);
        const st = try probe.stat(gio);
        res.content_type = httpz.ContentType.forFile(asset);
        res.header("Content-Length", try std.fmt.allocPrint(req.arena, "{d}", .{st.size}));
        return;
    }
    const content = readWholeFile(req.arena, path, max_static_size) catch {
        res.status = 404;
        res.body = "Not found";
        return;
    };
    defer req.arena.free(content);
    res.content_type = httpz.ContentType.forFile(asset);
    res.body = try req.arena.dupe(u8, content);
}

fn fmt(req: *httpz.Request, res: *httpz.Response) !void {
    defer std.log.info("{any} {d} {s}", .{ req.method, res.status, req.url.raw });
    const b = try req.formData();
    const code = b.get("body") orelse "";
    const out = try runFmt(req.arena, code);
    const parsed_err = try replaceAll(req.arena, out.stderr, "<stdin>", "prog.zig");
    try res.json(.{ .Error = parsed_err, .Body = out.stdout }, .{});
}

fn share(req: *httpz.Request, res: *httpz.Response) !void {
    defer std.log.info("{any} {d} {s}", .{ req.method, res.status, req.url.raw });
    const code = req.body() orelse "";
    if (code.len == 0 or code.len > max_snippet_size) {
        res.status = 400;
        res.body = "Invalid snippet size";
        return;
    }
    const id = try snippetId(code);
    if (std.mem.eql(u8, get(req.arena, id) catch "", "")) {
        try put(id, code);
    }
    res.body = try res.arena.dupe(u8, id);
    res.content_type = .TEXT;
}

fn metrics(req: *httpz.Request, res: *httpz.Response) !void {
    defer std.log.info("{any} {d} {s}", .{ req.method, res.status, req.url.raw });
    res.content_type = .TEXT;
    return httpz.writeMetrics(res.writer());
}

const output = struct {
    stdout: []const u8,
    stderr: []const u8,
};

pub fn runFmt(alloc: std.mem.Allocator, code: []const u8) !output {
    var formatted: []const u8 = "";
    const source = try alloc.dupeSentinel(u8, code, 0);
    defer alloc.free(source);
    var tree = try std.zig.Ast.parse(alloc, source, .{});
    defer tree.deinit(alloc);

    var err_text: []const u8 = "";
    if (tree.errors.len != 0) {
        var zir = try std.zig.AstGen.generate(alloc, tree);
        defer zir.deinit(alloc);
        var wip_errors = try std.zig.ErrorBundle.Wip.init(alloc);
        defer wip_errors.deinit();
        try wip_errors.addZirErrorMessages(zir, tree, source, "<stdin>");
        var error_bundle = try wip_errors.toOwnedBundle("");
        defer error_bundle.deinit(alloc);
        var aw: std.Io.Writer.Allocating = .init(alloc);
        defer aw.deinit();
        try error_bundle.renderToWriter(.{}, &aw.writer);
        err_text = try alloc.dupe(u8, aw.writer.buffer[0..aw.writer.end]);
    } else {
        formatted = try tree.renderAlloc(alloc);
    }
    return output{
        .stdout = try alloc.dupe(u8, formatted),
        .stderr = err_text,
    };
}

fn replaceAll(alloc: std.mem.Allocator, haystack: []const u8, needle: []const u8, replacement: []const u8) ![]const u8 {
    if (haystack.len == 0 or needle.len == 0) return try alloc.dupe(u8, haystack);
    var count: usize = 0;
    var i: usize = 0;
    while (std.mem.indexOfPos(u8, haystack, i, needle)) |idx| {
        count += 1;
        i = idx + needle.len;
    }
    if (count == 0) return try alloc.dupe(u8, haystack);
    var out = try alloc.alloc(u8, haystack.len + count * (replacement.len - needle.len));
    var dst: usize = 0;
    var src: usize = 0;
    while (std.mem.indexOfPos(u8, haystack, src, needle)) |idx| {
        @memcpy(out[dst .. dst + (idx - src)], haystack[src..idx]);
        dst += idx - src;
        @memcpy(out[dst .. dst + replacement.len], replacement);
        dst += replacement.len;
        src = idx + needle.len;
    }
    @memcpy(out[dst..], haystack[src..]);
    return out;
}

fn snippetId(body: []const u8) ![]const u8 {
    var hash: [32]u8 = undefined;
    var sha256 = std.crypto.hash.sha2.Sha256.init(.{});
    sha256.update(salt);
    sha256.update(body);
    sha256.final(hash[0..]);
    const base64 = std.base64.Base64Encoder.init(std.base64.url_safe_alphabet_chars, null);
    var out_buf: [64]u8 = undefined;
    const encoded = base64.encode(&out_buf, &hash);
    var hashLen: usize = 11;
    while (hashLen <= encoded.len and encoded[hashLen - 1] == '_') {
        hashLen += 1;
    }
    return try gpa.dupe(u8, encoded[0..hashLen]);
}

// --- sqlite (local file, system libsqlite3) ---
// One connection per operation: avoids sharing a handle across httpz
// worker threads. SQLite file locking serializes concurrent writers.

fn sqliteErr(rc: c_int) !void {
    if (rc != SQLITE_OK and rc != SQLITE_DONE and rc != SQLITE_ROW) {
        std.log.err("sqlite error {d}: {s}", .{ rc, std.mem.span(sqlite3_errstr(rc)) });
        return error.Sqlite;
    }
}

fn openDb() !*sqlite3 {
    const zpath = try gpa.dupeSentinel(u8, db_path_global, 0);
    defer gpa.free(zpath);
    var handle: ?*sqlite3 = null;
    try sqliteErr(sqlite3_open(zpath, &handle));
    _ = sqlite3_busy_timeout(handle, 5000);
    return handle orelse error.Sqlite;
}

fn initDb(path: []const u8) !void {
    db_path_global = try gpa.dupe(u8, path);
    const handle = try openDb();
    defer _ = sqlite3_close(handle);
    const sql =
        \\CREATE TABLE IF NOT EXISTS snippets (id TEXT PRIMARY KEY, value TEXT);
    ;
    var errmsg: ?[*:0]u8 = null;
    const rc = sqlite3_exec(handle, sql, null, null, &errmsg);
    if (errmsg) |msg| {
        defer sqlite3_free(msg);
        if (rc != SQLITE_OK) {
            std.log.err("sqlite init failed: {s}", .{std.mem.span(msg)});
            return error.Sqlite;
        }
    }
    try sqliteErr(rc);
}

fn closeDb() void {}

fn put(id: []const u8, code: []const u8) !void {
    const handle = try openDb();
    defer _ = sqlite3_close(handle);
    const sql = "INSERT OR IGNORE INTO snippets (id, value) VALUES(?1, ?2)";
    var stmt: ?*sqlite3_stmt = null;
    try sqliteErr(sqlite3_prepare_v2(handle, sql, -1, &stmt, null));
    defer _ = sqlite3_finalize(stmt);
    try sqliteErr(sqlite3_bind_text(stmt, 1, id.ptr, @intCast(id.len), SQLITE_TRANSIENT));
    try sqliteErr(sqlite3_bind_text(stmt, 2, code.ptr, @intCast(code.len), SQLITE_TRANSIENT));
    const rc = sqlite3_step(stmt);
    if (rc != SQLITE_DONE) try sqliteErr(rc);
}

fn get(alloc: std.mem.Allocator, id: []const u8) ![]const u8 {
    const handle = try openDb();
    defer _ = sqlite3_close(handle);
    const sql = "SELECT value FROM snippets WHERE id = ?1";
    var stmt: ?*sqlite3_stmt = null;
    try sqliteErr(sqlite3_prepare_v2(handle, sql, -1, &stmt, null));
    defer _ = sqlite3_finalize(stmt);
    try sqliteErr(sqlite3_bind_text(stmt, 1, id.ptr, @intCast(id.len), SQLITE_TRANSIENT));
    const rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) {
        const text_ptr = sqlite3_column_text(stmt, 0);
        const n: usize = @intCast(sqlite3_column_bytes(stmt, 0));
        if (text_ptr == null) return error.SnippetNotFound;
        const slice: []const u8 = text_ptr.?[0..n];
        return try alloc.dupe(u8, slice);
    } else if (rc == SQLITE_DONE) {
        return error.SnippetNotFound;
    } else {
        try sqliteErr(rc);
        return error.SnippetNotFound;
    }
}
