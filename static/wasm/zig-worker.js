// zig-worker: compiles Zig source to wasm using zig.wasm (port of
// zigtools/playground src/workers/zig.ts to a plain ES-module worker,
// no bundler required).
//
// Expects sibling artifacts served by the backend:
//   /static/wasm/zig.wasm
//   /static/wasm/compiler_rt.o
//   /static/wasm/zig.tar.gz   (lib/std only tarball)
//
// Protocol (same as upstream):
//   in:  { run: "<source>" }
//   out: { stderr: "<chunk>" }* , { compiled: ArrayBuffer } | { failed: true }

import {
  WASI,
  PreopenDirectory,
  OpenFile,
  File,
  Directory,
  ConsoleStdout,
  wasi as wasi_defs,
} from "./vendor/browser_wasi_shim.js";
import { untar } from "./vendor/untar.js";

function stderrOutput() {
  const dec = new TextDecoder("utf-8", { fatal: false });
  const out = new ConsoleStdout((buffer) => {
    postMessage({ stderr: dec.decode(buffer, { stream: true }) });
  });
  out.fd_pwrite = (data, offset) => {
    return { ret: wasi_defs.ERRNO_SPIPE, nwritten: 0 };
  };
  return out;
}

async function getLibDirectory() {
  const response = await fetch("/static/wasm/zig.tar.gz");
  if (!response.ok) throw new Error("missing /static/wasm/zig.tar.gz (run tools/fetch-wasm.sh)");
  let arrayBuffer = await response.arrayBuffer();
  const magic = new Uint8Array(arrayBuffer).slice(0, 2);
  if (magic[0] == 0x1f && magic[1] == 0x8b) {
    const ds = new DecompressionStream("gzip");
    arrayBuffer = await new Response(new Response(arrayBuffer).body.pipeThrough(ds)).arrayBuffer();
  }
  const entries = untar(arrayBuffer);
  const root = new Map();
  for (const e of entries) {
    if (!e.filename.startsWith("lib/")) continue;
    const segs = e.filename.slice("lib/".length).split("/");
    let c = root;
    for (const seg of segs.slice(0, -1)) {
      if (!c.has(seg)) c.set(seg, new Map());
      c = c.get(seg);
    }
    c.set(segs[segs.length - 1], e.fileData);
  }
  function build(node) {
    return new Directory(
      [...node.entries()].map(([key, value]) => {
        if (value instanceof Uint8Array) return [key, new File(value)];
        return [key, build(value)];
      }),
    );
  }
  return build(root);
}

const resources = Promise.all([
  getLibDirectory(),
  fetch("/static/wasm/compiler_rt.o").then((r) => {
    if (!r.ok) throw new Error("missing /static/wasm/compiler_rt.o (run tools/fetch-wasm.sh)");
    return r.arrayBuffer();
  }),
  WebAssembly.compileStreaming(fetch("/static/wasm/zig.wasm")),
]);

const cacheDirectory = new Map();
let currentlyRunning = false;

async function run(source) {
  if (currentlyRunning) return;
  currentlyRunning = true;
  try {
    const [libDirectory, compilerRtObject, zigModule] = await resources;
    const args = ["zig.wasm", "build-exe", "main.zig", "compiler_rt.o", "-fno-compiler-rt", "-fno-ubsan-rt"];
    const env = [];
    const fds = [
      new OpenFile(new File([])), // stdin
      stderrOutput(), // stdout
      stderrOutput(), // stderr
      new PreopenDirectory(".", new Map([
        ["main.zig", new File(new TextEncoder().encode(source))],
        ["compiler_rt.o", new File(compilerRtObject)],
      ])),
      new PreopenDirectory("/lib", libDirectory.contents),
      new PreopenDirectory("/cache", cacheDirectory),
    ];
    const wasi = new WASI(args, env, fds, { debug: false });
    const instance = await WebAssembly.instantiate(zigModule, {
      wasi_snapshot_preview1: wasi.wasiImport,
    });
    const exitCode = wasi.start(instance);
    if (exitCode == 0) {
      const cwd = wasi.fds[3];
      const mainWasm = cwd.dir.contents.get("main.wasm");
      if (mainWasm) {
        const copy = mainWasm.data.buffer.slice(
          mainWasm.data.byteOffset,
          mainWasm.data.byteOffset + mainWasm.data.byteLength,
        );
        postMessage({ compiled: copy }, [copy]);
        return;
      }
    }
    postMessage({ failed: true });
  } catch (err) {
    postMessage({ stderr: `${err}` });
    postMessage({ failed: true });
  } finally {
    currentlyRunning = false;
  }
}

onmessage = (event) => {
  if (event.data.run !== undefined) run(event.data.run);
};
