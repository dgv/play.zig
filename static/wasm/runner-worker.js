// runner-worker: executes compiled Zig wasm (port of
// zigtools/playground src/workers/runner.ts).
//   in:  { run: ArrayBuffer }
//   out: { stderr: "<chunk>" }* , { done: true, exitCode }

import {
  WASI,
  PreopenDirectory,
  OpenFile,
  File,
  ConsoleStdout,
  wasi as wasi_defs,
} from "./vendor/browser_wasi_shim.js";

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

async function run(wasmData) {
  const args = ["main.wasm"];
  const env = [];
  const fds = [
    new OpenFile(new File([])), // stdin
    stderrOutput(), // stdout
    stderrOutput(), // stderr
    new PreopenDirectory(".", new Map([])),
  ];
  const wasi = new WASI(args, env, fds);
  const { instance } = await WebAssembly.instantiate(wasmData, {
    wasi_snapshot_preview1: wasi.wasiImport,
  });
  let exitCode = 0;
  try {
    exitCode = wasi.start(instance);
  } catch (err) {
    postMessage({ stderr: `${err}` });
    exitCode = 1;
  }
  postMessage({ done: true, exitCode });
}

onmessage = (event) => {
  if (event.data.run) run(event.data.run);
};
