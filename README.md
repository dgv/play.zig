# play.zig
[![zig version](https://img.shields.io/badge/0.17.1-orange?style=flat&logo=zig&label=Zig&color=%23eba742)](https://ziglang.org/download/)
[![zon deps](https://img.shields.io/badge/deps%20-2-orange?color=%23eba742)](https://github.com/dgv/play.zig/blob/main/build.zig.zon)
[![build](https://github.com/dgv/play.zig/actions/workflows/build.yml/badge.svg)](https://github.com/dgv/play.zig/actions/workflows/build.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

![play.zig](https://github.com/dgv/play.zig/blob/main/screenshot.png)

play.zig is just another Zig playground. The UI is the classic Go-playground
style (CodeMirror + Run/Format/Share); **code runs in your browser** via
`zig.wasm` (WASI, ported from [zigtools/playground](https://github.com/zigtools/playground)).

### Motivation

During my learning I miss some place to run [ziglings](https://codeberg.org/ziglings/exercises/) or share code quickly, so here we go. Another playgrounds implementations:

- [playground from zigtools](https://github.com/zigtools/playground): nice, but weird highlighting, no fmt or share.
- [zig-play](https://github.com/gsquire/zig-play): slow, no share option.

Related:

- [zigbin.io](https://zigbin.io/): another purpose but nice, run zig trunk version by default, can run and share local files there via curl, no fmt.
- [zig.run](https://github.com/jlauman/zig.run): nice, written in zig but offline, confused layout, no share option. give me the idea to add ziggy ;)

### Run locally with docker

```bash
docker run --rm -p 8080:8080 dgvargas/play-zig
```

### Run locally from the source
```bash
git clone https://github.com/dgv/play.zig; cd play.zig
zig build run
```

### Env vars

```
ADDR Binding Address (default: 0.0.0.0)
PORT port binding number (defult: 8080)
DB_PATH sqlite file for shared snippets (default: "snippets.db")
```
