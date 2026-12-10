// wasm-loader: browser-side Zig toolchain (port of zigtools/playground
// workers to bundler-free ES modules). Keeps the exact same UI:
// playground.js keeps calling transport.Run(body, output) and fmt/share
// still POST to the backend. Only Run moves from POST /compile to local
// zig.wasm + runner.
//
// Requires (see tools/fetch-wasm.sh):
//   /static/wasm/zig.wasm, compiler_rt.o, zig.tar.gz (run)
//   /static/wasm/zls.wasm (optional: autocomplete + diagnostics)

(function () {
  "use strict";

  var wasmStatus = { checked: false, ok: false };

  // Existence probe for wasm blobs. Prefers HEAD (headers only); falls back
  // to a cancelled ranged GET so it also works against servers that only
  // route GET /static/*.
  function blobExists(url) {
    return fetch(url, { method: "HEAD" }).then(function (r) {
      if (r.ok) return true;
      return tryRange(url);
    }).catch(function () {
      return tryRange(url);
    });
  }

  function tryRange(url) {
    return fetch(url, { headers: { Range: "bytes=0-0" } }).then(function (r) {
      if (r.body) {
        try { r.body.cancel(); } catch (e) {}
      }
      return r.status === 206 || r.status === 200;
    }).catch(function () {
      return false;
    });
  }

  function checkWasm() {
    if (wasmStatus.checked) return Promise.resolve(wasmStatus.ok);
    wasmStatus.checked = true;
    return blobExists("/static/wasm/zig.wasm").then(function (ok) {
      wasmStatus.ok = ok;
      return ok;
    });
  }

  function error(output, msg) {
    output({ Kind: "start" });
    output({ Kind: "stderr", Body: msg });
  }

  // A worker-level failure surfaces as a bare Event ("[object Event]") with
  // no message. Fetch the worker script to tell a 404/MIME problem apart
  // from a module-evaluation failure (whose details land in DevTools console).
  function diagnoseWorker(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) return "worker script " + url + " -> HTTP " + r.status + " (server misconfiguration)";
      var ct = r.headers.get("content-type") || "";
      if (ct.indexOf("javascript") === -1 && ct.indexOf("ecmascript") === -1) {
        return "worker script " + url + " served as " + ct + " (module workers need a JavaScript MIME type)";
      }
      return (
        "worker script " + url + " loads OK, but the module failed to evaluate " +
        "(open DevTools console for the real error; usually a failed import inside the worker)"
      );
    }).catch(function (e) {
      return "cannot fetch " + url + ": " + e;
    });
  }

  function onWorkerError(output, seq, cur, killed, name, url) {
    return function () {
      if (seq != cur || killed()) return;
      output({ Kind: "stderr", Body: name + " worker failed to start. Diagnosing...\n" });
      diagnoseWorker(url).then(function (msg) {
        if (seq != cur || killed()) return;
        error(output, msg + "\n");
      });
    };
  }

  function WasmTransport() {
    var seq = 0;
    return {
      Run: function (body, output, options) {
        seq++;
        var cur = seq;
        var zigWorker = null;
        var runnerWorker = null;
        var killed = false;
        var started = false;

        function emitStart() {
          if (!started && !killed && seq == cur) {
            started = true;
            output({ Kind: "start" });
          }
        }

        checkWasm().then(function (ok) {
          if (seq != cur || killed) return;
          if (!ok) {
            error(
              output,
              "Browser toolchain missing: /static/wasm/zig.wasm not found.\n" +
                "Ask the server admin to run tools/fetch-wasm.sh.\n",
            );
            return;
          }
          var startedAt = performance.now();
          var compileLog = "";
          emitStart();
          // Shown while zig.wasm works; replaced (via a fresh `start`,
          // which clears) once compilation finishes, successfully or not.
          output({ Kind: "stderr", Body: "Compiling in browser...\n" });
          try {
            zigWorker = new Worker("/static/wasm/zig-worker.js", { type: "module" });
          } catch (e) {
            error(output, "Could not start compile worker: " + e + "\n");
            return;
          }
          zigWorker.onmessage = function (ev) {
            if (seq != cur || killed) return;
            var d = ev.data || {};
            if (d.stderr) {
              emitStart();
              compileLog += d.stderr;
              output({ Kind: "stderr", Body: d.stderr });
              return;
            }
            if (d.compiled) {
              output({ Kind: "start" }); // replace the "Compiling..." preamble
              output({
                Kind: "stderr",
                Body: "Compiled in " + Math.round(performance.now() - startedAt) + " ms. Running...\n",
              });
              try {
                runnerWorker = new Worker("/static/wasm/runner-worker.js", { type: "module" });
              } catch (e) {
                error(output, "Could not start run worker: " + e + "\n");
                return;
              }
              var runStarted = performance.now();
              runnerWorker.onmessage = function (rev) {
                if (seq != cur || killed) return;
                var rd = rev.data || {};
                if (rd.stderr) {
                  output({ Kind: "stderr", Body: rd.stderr });
                  return;
                }
                if (rd.done) {
                  output({
                    Kind: "stderr",
                    Body: "\n[Ran in " + Math.round(performance.now() - runStarted) + " ms, exit code " + rd.exitCode + "]\n",
                  });
                  cleanup();
                }
              };
              runnerWorker.onerror = onWorkerError(output, seq, cur, function () { return killed; }, "Run", "/static/wasm/runner-worker.js");
              runnerWorker.postMessage({ run: d.compiled }, [d.compiled]);
              return;
            }
            if (d.failed) {
              output({ Kind: "start" }); // replace the preamble with the diagnostics
              output({ Kind: "stderr", Body: compileLog || "Compilation failed.\n" });
              cleanup();
            }
          };
          zigWorker.onerror = onWorkerError(output, seq, cur, function () { return killed; }, "Compilation", "/static/wasm/zig-worker.js");
          zigWorker.postMessage({ run: body });
        });

        function cleanup() {
          if (zigWorker) {
            try { zigWorker.terminate(); } catch (e) {}
            zigWorker = null;
          }
          if (runnerWorker) {
            try { runnerWorker.terminate(); } catch (e) {}
            runnerWorker = null;
          }
        }

        return {
          Kill: function () {
            killed = true;
            cleanup();
          },
        };
      },
    };
  }

  window.WasmTransport = WasmTransport;
  window.__wasmCheck = checkWasm;
})();
