// zls-client: minimal ZLS bridge for the CodeMirror 5 editor.
// Only activates when /static/wasm/zls.wasm exists. Provides:
//   - diagnostics (publishDiagnostics -> errLine highlight + title tooltip)
//   - automatic autocomplete while typing ('std.' etc., like upstream
//     zigtools/playground) plus Ctrl-Space as a manual fallback
// No visual changes otherwise: same theme, same layout.
(function () {
  "use strict";

  var worker = null;
  var ready = false;
  var started = false;
  var queue = [];
  var nextId = 1;
  var pending = {};
  var diagnosticsHandler = null;
  var docVersion = 0;
  var codeMirror = null;

  function setStatus(s) {
    window.__zlsStatus = s;
  }
  setStatus("idle");

  function log() {
    if (window.DEBUG_ZLS) console.debug.apply(console, ["[zls]"].concat([].slice.call(arguments)));
  }

  function warn() {
    console.warn.apply(console, ["[zls]"].concat([].slice.call(arguments)));
  }

  function checkZls() {
    return fetch("/static/wasm/zls.wasm", { method: "HEAD" }).then(function (r) {
      if (r.ok) return true;
      return fetch("/static/wasm/zls.wasm", { headers: { Range: "bytes=0-0" } }).then(function (rr) {
        if (rr.body) { try { rr.body.cancel(); } catch (e) {} }
        return rr.status === 206 || rr.status === 200;
      });
    }).catch(function () { return false; });
  }

  function send(obj) {
    var msg = JSON.stringify(obj);
    log("->", msg.slice(0, 400));
    if (ready && worker) worker.postMessage(msg);
    else queue.push(msg);
  }

  function request(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      send({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }

  function notify(method, params) {
    send({ jsonrpc: "2.0", method: method, params: params });
  }

  function uri() { return "file:///main.zig"; }

  function applyDiagnostics(diags) {
    if (!codeMirror) return;
    // clear previous marks
    for (var i = 0; i < codeMirror.lineCount(); i++) {
      codeMirror.removeLineClass(i, null, "errLine");
    }
    (diags || []).forEach(function (d) {
      try {
        var line = d.range.start.line;
        if (line >= 0 && line < codeMirror.lineCount()) {
          codeMirror.addLineClass(line, null, "errLine");
        }
      } catch (e) {}
    });
    if (diagnosticsHandler) diagnosticsHandler(diags);
  }

  function didOpenOrChange(text) {
    docVersion++;
    if (docVersion === 1) {
      notify("textDocument/didOpen", {
        textDocument: { uri: uri(), languageId: "zig", version: docVersion, text: text },
      });
    } else {
      notify("textDocument/didChange", {
        textDocument: { uri: uri(), version: docVersion },
        contentChanges: [{ text: text }],
      });
    }
  }

  var changeTimer = null;
  var initialized = false;
  var autoTimer = null;
  var lastPick = 0;

  function scheduleSync() {
    if (!codeMirror || !initialized) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(function () {
      didOpenOrChange(codeMirror.getValue());
    }, 400);
  }

  // Push the current buffer to ZLS immediately (messages stay ordered on the
  // single postMessage channel, so a completion request sent right after
  // observes this exact text). Used before every completion request because
  // the debounced scheduleSync above may lag behind fast typing.
  function syncNow() {
    if (!codeMirror || !initialized) return;
    if (changeTimer) { clearTimeout(changeTimer); changeTimer = null; }
    didOpenOrChange(codeMirror.getValue());
  }

  var hintLoadWarned = false;
  function ensureShowHint(cb) {
    if (window.CodeMirror && window.CodeMirror.showHint) return cb();
    var css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/static/codemirror/addon/hint/show-hint.min.css";
    document.head.appendChild(css);
    var s = document.createElement("script");
    s.src = "/static/codemirror/addon/hint/show-hint.min.js";
    s.onload = cb;
    s.onerror = function () {
      if (!hintLoadWarned) {
        hintLoadWarned = true;
        setStatus("error: show-hint addon failed to load");
        warn("could not load /static/codemirror/addon/hint/show-hint.min.js — autocomplete disabled");
      }
      cb();
    };
    document.head.appendChild(s);
  }

  function setupCompletion(cm) {
    // Manual trigger (kept as a fallback); automatic triggering below covers
    // normal typing, mirroring the upstream zigtools/playground behaviour.
    cm.setOption("extraKeys", Object.assign({}, cm.getOption("extraKeys"), {
      "Ctrl-Space": function () {
        if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
        openCompletion();
      },
    }));
    // Automatic trigger on typing: '.' (std.|), '@' (@import|), identifiers.
    // While the popup is open, CodeMirror re-invokes our hint on every
    // keystroke (updateOnCursorActivity), so the list stays live.
    cm.on("inputRead", function (cm, change) {
      if (!change || !change.text) return;
      if (change.origin === "setValue" || change.origin === "complete" || change.origin === "+complete") return;
      if (Date.now() - lastPick < 400) return; // just picked an item; don't reopen
      if (cm.state.completionActive) return; // update path re-queries by itself
      var inserted = change.text.join("\n");
      if (inserted.length === 0 || inserted.length > 5 || inserted.indexOf("\n") !== -1) return;
      var ch = inserted.charAt(inserted.length - 1);
      if (/[A-Za-z0-9_.@]/.test(ch)) {
        if (autoTimer) clearTimeout(autoTimer);
        var immediate = (ch === "." || ch === "@");
        autoTimer = setTimeout(function () {
          autoTimer = null;
          openCompletion();
        }, immediate ? 30 : 150);
      }
    });
  }

  // Shared hint: recomputes cursor + prefix on every invocation (the addon
  // calls it again for live updates while the popup is open) and asks ZLS.
  // Returns a Promise; the addon drops stale responses via its tick guard.
  function zigHint(cm) {
    var cursor = cm.getCursor();
    var m = /[A-Za-z0-9_]+$/.exec(cm.getRange({ line: cursor.line, ch: 0 }, cursor));
    var prefix = (m && m[0]) || "";
    syncNow();
    return request("textDocument/completion", {
      textDocument: { uri: uri() },
      position: { line: cursor.line, character: cursor.ch },
      context: { triggerKind: 1 },
    }).then(function (res) {
      var items = (res && (res.items || res)) || [];
      var list = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i] || {};
        var text = it.insertText || it.label;
        if (!text) continue;
        if (prefix && text.indexOf(prefix) !== 0) continue; // client-side filter
        list.push({
          text: text,
          displayText: it.label + (it.detail ? "  " + it.detail : ""),
          hint: function (ed, data, completion) {
            lastPick = Date.now();
            ed.replaceRange(completion.text, data.from, data.to);
          },
        });
      }
      return {
        list: list,
        from: { line: cursor.line, ch: cursor.ch - prefix.length },
        to: cursor,
      };
    }).catch(function () {
      return { list: [], from: cursor, to: cursor };
    });
  }

  // Popup forensics: the widget is removed from the DOM when it closes
  // (e.g. as soon as DevTools takes focus), so snapshot its class and
  // computed colors while it's open. Read with: window.__zlsPopupInfo
  window.__zlsPopupInfo = "(no completion popup opened yet)";
  function snapshotPopup() {
    var tries = 0;
    var iv = setInterval(function () {
      var h = document.querySelector(".CodeMirror-hints");
      if (h || ++tries > 30) {
        clearInterval(iv);
        if (!h) {
          window.__zlsPopupInfo = "(popup never appeared — likely empty result list)";
          return;
        }
        var cs = window.getComputedStyle(h);
        var active = h.querySelector(".CodeMirror-hint-active");
        var acs = active ? window.getComputedStyle(active) : null;
        window.__zlsPopupInfo =
          "class: '" + h.className + "'" +
          " | popup bg: " + cs.backgroundColor +
          " | active item bg: " + (acs ? acs.backgroundColor : "(none selected)");
      }
    }, 100);
  }

  function openCompletion() {
    if (!codeMirror || !initialized) return;
    ensureShowHint(function () {
      if (typeof codeMirror.showHint !== "function") return; // load failed, already warned
      codeMirror.showHint({ hint: zigHint, completeSingle: false });
      snapshotPopup();
    });
  }

  // One-command self-test for pasting into the issue report:
  //   await window.__zlsDiagnose()
  // Checks static-file reachability plus a live LSP completion round-trip
  // with an 8s timeout, and returns everything as plain text.
  function diagnose() {
    var lines = [];
    lines.push("status: " + window.__zlsStatus);
    lines.push("worker: " + (worker ? "created" : "none"));
    lines.push("initialized: " + initialized);
    function check(url) {
      return fetch(url, { method: "HEAD" }).then(function (r) {
        return url + " -> HTTP " + r.status;
      }).catch(function (e) {
        return url + " -> fetch failed: " + e;
      });
    }
    return Promise.all([
      check("/static/wasm/zls-worker.js"),
      check("/static/wasm/zls.wasm"),
      check("/static/wasm/zig.tar.gz"),
      check("/static/codemirror/addon/hint/show-hint.min.js"),
    ]).then(function (checks) {
      lines = lines.concat(checks);
      if (!worker) {
        lines.push("LSP ping: skipped (no worker)");
        return lines.join("\n");
      }
      var id = nextId++;
      return new Promise(function (resolve) {
        var done = false;
        pending[id] = {
          resolve: function (v) { if (!done) { done = true; resolve(v); } },
          reject: function (e) { if (!done) { done = true; resolve({ __error: String((e && e.message) || e) }); } },
        };
        worker.postMessage(JSON.stringify({
          jsonrpc: "2.0", id: id, method: "textDocument/completion",
          params: { textDocument: { uri: uri() }, position: { line: 0, character: 0 } },
        }));
        setTimeout(function () {
          if (!done) {
            done = true;
            delete pending[id];
            resolve({ __error: "timeout: no LSP response in 8s (worker alive, ZLS not answering — check DevTools console + network tab)" });
          }
        }, 8000);
      }).then(function (res) {
        if (res && res.__error) {
          lines.push("LSP ping: " + res.__error);
        } else {
          var items = (res && (res.items || res)) || [];
          lines.push("LSP ping: OK (" + items.length + " items)");
        }
        return lines.join("\n");
      });
    });
  }
  window.__zlsDiagnose = diagnose;

  function init(cm) {
    if (started) return;
    started = true;
    codeMirror = cm;
    setStatus("checking");
    checkZls().then(function (ok) {
      if (!ok) {
        setStatus("unavailable");
        warn("zls.wasm missing, editor assistance disabled (run tools/fetch-wasm.sh)");
        return;
      }
      setStatus("starting");
      try {
        worker = new Worker("/static/wasm/zls-worker.js", { type: "module" });
      } catch (e) {
        setStatus("error: worker creation failed");
        warn("cannot start zls worker:", e);
        return;
      }
      worker.onmessage = function (ev) {
        var raw = ev.data;
        var msg;
        try { msg = JSON.parse(raw); } catch (e) { return; }
        if (msg.stderr && !msg.jsonrpc) {
          // Worker-side failures (wasm fetch/instantiate, createServer, untar).
          // Always loud: without this the status sits at "starting" forever.
          warn("worker:", msg.stderr);
          return;
        }
        log("<-", raw.slice(0, 400));
        if (msg.id !== undefined && pending[msg.id]) {
          var p = pending[msg.id];
          delete pending[msg.id];
          if (msg.error) p.reject(msg.error);
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === "textDocument/publishDiagnostics") {
          applyDiagnostics(msg.params && msg.params.diagnostics);
        }
      };
      worker.onerror = function (e) {
        setStatus("error: worker failed (see console)");
        warn("zls worker error (often a bare-import/import-map problem):", e && (e.message || e));
      };
      ready = true;
      queue.forEach(function (m) { worker.postMessage(m); });
      queue = [];

      setTimeout(function () {
        if (!initialized) {
          setStatus("error: initialize timeout (no response in 15s)");
          warn("zls initialize timed out — worker loaded but ZLS did not answer. Open DevTools console/network tab and look for /static/wasm/* failures.");
        }
      }, 15000);

      request("initialize", {
        processId: null,
        rootUri: "file:///",
        capabilities: {
          textDocument: {
            publishDiagnostics: { relatedInformation: false },
            completion: { completionItem: { snippetSupport: false } },
            hover: { contentFormat: ["plaintext"] },
          },
        },
      }).then(function () {
        setStatus("ready");
        initialized = true;
        notify("initialized", {});
        didOpenOrChange(cm.getValue());
        cm.on("change", scheduleSync);
        setupCompletion(cm);
        ensureShowHint(function () {}); // warm the addon cache for instant popups
      }).catch(function (e) {
        setStatus("error: initialize failed");
        warn("zls initialize failed:", e);
      });
    });
  }

  window.ZlsClient = { init: init, onDiagnostics: function (h) { diagnosticsHandler = h; } };
})();
