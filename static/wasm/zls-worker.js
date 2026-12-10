// zls-worker: runs zls.wasm in-browser (port of zigtools/playground
// src/workers/zls.ts). Speaks LSP JSON-RPC over postMessage with strings.
//   in:  "<lsp json message>"
//   out: "<lsp json response/notification>"
import { WASI, PreopenDirectory, ConsoleStdout, Fd, Directory, File } from "./vendor/browser_wasi_shim.js";
import { untar } from "./vendor/untar.js";

class Stdio extends Fd {
  fd_write(slice) {
    throw new Error("Cannot write");
  }
  fd_read(size) {
    throw new Error("Cannot read");
  }
}

let instance = null;
let bufferedMessages = [];

function sendMessage(message) {
  const inputMessageBuffer = new TextEncoder().encode(message);
  const exports = instance.exports;
  const ptr = exports.allocMessage(inputMessageBuffer.length);
  new Uint8Array(exports.memory.buffer).set(inputMessageBuffer, ptr);
  exports.call();
  const count = exports.outputMessageCount();
  for (let i = 0; i < count; i++) {
    const start = exports.outputMessagePtr(i);
    const end = start + exports.outputMessageLen(i);
    const buf = new Uint8Array(exports.memory.buffer).slice(start, end);
    postMessage(new TextDecoder().decode(buf));
  }
}

onmessage = (event) => {
  if (instance) {
    sendMessage(event.data);
  } else {
    bufferedMessages.push(event.data);
  }
};

async function getLibDirectory(Directory, File) {
  const response = await fetch("/static/wasm/zig.tar.gz");
  if (!response.ok) throw new Error("missing /static/wasm/zig.tar.gz");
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

(async () => {
  try {
    const libDirectory = await getLibDirectory(Directory, File);
    const args = ["zls.wasm"];
    const env = [];
    const fds = [
      new Stdio(), // stdin
      new Stdio(), // stdout
      ConsoleStdout.lineBuffered((line) => postMessage(JSON.stringify({ stderr: line }))), // stderr
      new PreopenDirectory(".", new Map([])),
      new PreopenDirectory("/lib", libDirectory.contents),
      new PreopenDirectory("/cache", new Map()),
    ];
    const wasi = new WASI(args, env, fds, { debug: false });
    const { instance: localInstance } = await WebAssembly.instantiateStreaming(
      fetch("/static/wasm/zls.wasm"),
      { wasi_snapshot_preview1: wasi.wasiImport },
    );
    wasi.inst = localInstance;
    localInstance.exports.createServer();
    instance = localInstance;
    for (const m of bufferedMessages) sendMessage(m);
    bufferedMessages = [];
  } catch (err) {
    postMessage(JSON.stringify({ stderr: `zls worker failed: ${err}` }));
  }
})();
