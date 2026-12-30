# Third-Party Notices

`AGY-Chrome-Extension` is licensed under the MIT License (see [LICENSE](LICENSE)).

This project is an original clean-room implementation. **Zero code has been copied from unlicensed or closed-source browser extensions.**

This file documents third-party Rust crates locked in `Cargo.lock` and reachable from the `agy-chrome` binary across all targets, plus runtime, bundled, and codegen-inlined JavaScript packages shipped in the browser extension bundle, together with collected upstream copyright notices and full license texts.

## Summary

- **Direct external Rust crates:** 18 (all declared in `Cargo.toml` / `crates/*/Cargo.toml`)
- **Transitive external Rust crates linked into `agy-chrome`:** 120 (117 normal + 3 build-time-only)
- **Total external Rust crates in `Cargo.lock`:** 138 (plus 6 workspace crates = 144 total packages)
- **Runtime / bundled / codegen-inlined JS packages:** 5 (1 direct runtime dependency: `preact`; 1 bundled build helper: `vite` module-preload polyfill; 3 schema-codegen packages: `ajv`, `fast-deep-equal`, `ajv-formats`)
- **Unshipped development / build-time JS packages:** 8 (`extension/package.json` `devDependencies` excluding `vite`, `ajv`, and `ajv-formats`)
- **Full license texts included:** 8
- **Upstream `NOTICE` files:** None found in any of the 138 Rust crate packages or the 5 runtime/bundled/codegen-inlined npm packages.

Dual- and tri-licensed Rust crates are redistributed under a permissive option (MIT or Apache-2.0, as elected per crate). Specifically, `r-efi` (`5.3.0`, `7.2.0`) is triple-licensed `MIT OR Apache-2.0 OR LGPL-2.1-or-later`; `AGY-Chrome-Extension` elects MIT or Apache-2.0 and does not redistribute `r-efi` under the LGPL-2.1-or-later option.

## Direct External Rust Dependencies (18)

Declared in root `Cargo.toml` `[workspace.dependencies]` / `crates/*/Cargo.toml` and locked in `Cargo.lock`:

| Crate | Version | SPDX License | Role |
| --- | --- | --- | --- |
| `clap` | `4.6.10` | `MIT OR Apache-2.0` | CLI argument parser for `agy-chrome` |
| `hex` | `0.4.3` | `MIT OR Apache-2.0` | Hexadecimal encoding and decoding |
| `hmac` | `0.12.1` | `MIT OR Apache-2.0` | HMAC message authentication |
| `libc` | `0.2.192` | `MIT OR Apache-2.0` | Unix C library bindings (non-Windows targets) |
| `rand` | `0.9.5` | `MIT OR Apache-2.0` | Cryptographic and general random number generation |
| `rmcp` | `3.17.1` | `Apache-2.0` | Official Rust Model Context Protocol server SDK (stdio transport; see licensing transition note below) |
| `schemars` | `1.2.3` | `MIT` | Draft 2020-12 JSON Schema generation (used unconditionally in `agy-mcp` via `rmcp::schemars`, and behind optional `schema-gen` feature in `agy-protocol`) |
| `serde` | `1.0.230` | `MIT OR Apache-2.0` | Serialization framework |
| `serde_json` | `1.0.157` | `MIT OR Apache-2.0` | JSON codec |
| `sha2` | `0.10.9` | `MIT OR Apache-2.0` | SHA-256 cryptographic hashing |
| `subtle` | `2.6.1` | `BSD-3-Clause` | Constant-time equality comparisons |
| `thiserror` | `2.0.27` | `MIT OR Apache-2.0` | Typed error derivation |
| `tokio` | `1.55.1` | `MIT` | Async runtime, I/O, timers, sync, IPC |
| `tokio-util` | `0.7.20` | `MIT` | Async utilities and cancellation helpers |
| `tracing` | `0.1.45` | `MIT` | Structured diagnostic instrumentation |
| `tracing-subscriber` | `0.3.24` | `MIT` | Diagnostic log subscriber and environment filter |
| `uuid` | `1.30.0` | `Apache-2.0 OR MIT` | UUID v4 generation for fenced identities |
| `windows-sys` | `0.61.2` | `MIT OR Apache-2.0` | Win32 API bindings (named pipes, ACLs, registry; Windows targets) |

> **Note on `rmcp` and `rmcp-macros` (`3.17.1`):** Upstream `LICENSE` states that the MCP project is transitioning from the MIT License to Apache-2.0. New code and specification contributions are licensed under Apache-2.0, contributions without explicit relicensing consent remain under the MIT License, and documentation (excluding specifications) is licensed under CC-BY-4.0. The full transition preamble is preserved in the License Texts section below.

## JavaScript / TypeScript Dependencies

### Shipped Runtime, Bundled, and Codegen-Inlined Packages (5)

| Package | Version | SPDX License | Inclusion | Role |
| --- | --- | --- | --- | --- |
| `preact` | `10.29.8` | `MIT` | Shipped runtime | Shipped UI runtime (Popup and Side Panel) |
| `vite` | `7.3.8` | `MIT` | Bundled helper | Multi-entry extension bundler; Vite's module-preload polyfill is bundled into the extension UI chunks (`assets/hooks.module-*.js`) |
| `ajv` | `8.21.0` | `MIT` | Codegen-inlined | Draft 2020-12 standalone schema validator compilation; `ucs2length` helper and generated validator logic are inlined into `extension/src/shared/generated/validators.js` and bundled into `background.js` (zero runtime `eval`/`new Function`) |
| `fast-deep-equal` | `3.1.5` | `MIT` | Codegen-inlined | Deep equality helper inlined via `ajv/dist/runtime/equal.js` as `__agy_equal` into `extension/src/shared/generated/validators.js` and bundled into `background.js` (zero external runtime import) |
| `ajv-formats` | `3.0.1` | `MIT` | Codegen only | Draft 2020-12 format support invoked during standalone validator compilation (no external runtime import emitted in `validators.js`) |

`preact` has zero runtime npm dependencies (its optional peer dependency `preact-render-to-string` is not installed or bundled).

### Development and Build-Time Packages (Not Shipped) (8)

Declared in `extension/package.json` `devDependencies` (8 unshipped packages used only for codegen, typechecking, linting, and testing; `vite`, `ajv`, and `ajv-formats` are listed above because Vite's module-preload polyfill and Ajv's generated validator code ship in the built extension bundle):

| Package | Version | SPDX License | Role |
| --- | --- | --- | --- |
| `json-schema-to-typescript` | `16.0.0` | `MIT` | TypeScript definition generation from JSON Schemas |
| `typescript` | `5.9.3` | `Apache-2.0` | Type checking and compilation |
| `vitest` | `4.1.12` | `MIT` | Extension unit test runner |
| `eslint` | `10.17.0` | `MIT` | JavaScript/TypeScript linter |
| `@eslint/js` | `10.0.1` | `MIT` | ESLint core JavaScript rules |
| `typescript-eslint` | `8.79.0` | `MIT` | TypeScript ESLint integration |
| `@types/chrome` | `0.3.10` | `MIT` | Chrome extension API type definitions |
| `@types/node` | `24.0.0` | `MIT` | Node.js type definitions |

## Transitive External Rust Dependencies (120)

Complete inventory of all additional non-workspace crates locked in `Cargo.lock` and reachable from `agy-chrome` across all targets (excluding the 18 direct external crates listed above; `18 + 120 = 138` total external crates). Crates marked `(build)` are build-time-only dependencies not linked into the final runtime binary.

| Crate | Version | SPDX License | Scope |
| --- | --- | --- | --- |
| `aho-corasick` | `1.1.5` | `Unlicense OR MIT` | transitive |
| `anstream` | `1.0.1` | `MIT OR Apache-2.0` | transitive |
| `anstyle` | `1.0.15` | `MIT OR Apache-2.0` | transitive |
| `anstyle-parse` | `1.0.1` | `MIT OR Apache-2.0` | transitive |
| `anstyle-query` | `1.1.6` | `MIT OR Apache-2.0` | transitive |
| `anstyle-wincon` | `3.0.12` | `MIT OR Apache-2.0` | transitive |
| `autocfg` | `1.5.2` | `Apache-2.0 OR MIT` | transitive (build) |
| `base64` | `0.23.1` | `MIT OR Apache-2.0` | transitive |
| `block-buffer` | `0.10.4` | `MIT OR Apache-2.0` | transitive |
| `block-buffer` | `0.12.3` | `MIT OR Apache-2.0` | transitive |
| `bumpalo` | `3.20.4` | `MIT OR Apache-2.0` | transitive |
| `bytes` | `1.12.2` | `MIT` | transitive |
| `cfg-if` | `1.0.5` | `MIT OR Apache-2.0` | transitive |
| `chrono` | `0.4.46` | `MIT OR Apache-2.0` | transitive |
| `clap_builder` | `4.6.10` | `MIT OR Apache-2.0` | transitive |
| `clap_derive` | `4.6.9` | `MIT OR Apache-2.0` | transitive |
| `clap_lex` | `1.1.2` | `MIT OR Apache-2.0` | transitive |
| `colorchoice` | `1.0.6` | `MIT OR Apache-2.0` | transitive |
| `const-oid` | `0.10.3` | `Apache-2.0 OR MIT` | transitive |
| `cpufeatures` | `0.2.17` | `MIT OR Apache-2.0` | transitive |
| `cpufeatures` | `0.3.2` | `MIT OR Apache-2.0` | transitive |
| `crypto-common` | `0.1.7` | `MIT OR Apache-2.0` | transitive |
| `crypto-common` | `0.2.2` | `MIT OR Apache-2.0` | transitive |
| `darling` | `0.24.1` | `MIT` | transitive |
| `darling_core` | `0.24.1` | `MIT` | transitive |
| `darling_macro` | `0.24.1` | `MIT` | transitive |
| `digest` | `0.10.7` | `MIT OR Apache-2.0` | transitive |
| `digest` | `0.11.3` | `MIT OR Apache-2.0` | transitive |
| `dyn-clone` | `1.0.20` | `MIT OR Apache-2.0` | transitive |
| `equivalent` | `1.0.3` | `Apache-2.0 OR MIT` | transitive |
| `errno` | `0.3.15` | `MIT OR Apache-2.0` | transitive |
| `futures` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-channel` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-core` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-executor` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-io` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-macro` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-sink` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-task` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `futures-util` | `0.3.34` | `MIT OR Apache-2.0` | transitive |
| `generic-array` | `0.14.7` | `MIT` | transitive |
| `getrandom` | `0.3.4` | `MIT OR Apache-2.0` | transitive |
| `getrandom` | `0.4.4` | `MIT OR Apache-2.0` | transitive |
| `hashbrown` | `0.17.2` | `MIT OR Apache-2.0` | transitive |
| `heck` | `0.5.0` | `MIT OR Apache-2.0` | transitive |
| `hybrid-array` | `0.4.16` | `MIT OR Apache-2.0` | transitive |
| `ident_case` | `1.0.1` | `MIT/Apache-2.0` | transitive |
| `indexmap` | `2.15.0` | `Apache-2.0 OR MIT` | transitive |
| `is_terminal_polyfill` | `1.70.2` | `MIT OR Apache-2.0` | transitive |
| `itoa` | `1.0.19` | `MIT OR Apache-2.0` | transitive |
| `jiff` | `1.1.1` | `Unlicense OR MIT` | transitive |
| `jiff-core` | `1.1.1` | `Unlicense OR MIT` | transitive |
| `jiff-static` | `1.1.1` | `Unlicense OR MIT` | transitive |
| `js-sys` | `0.3.108` | `MIT OR Apache-2.0` | transitive |
| `lazy_static` | `1.5.1` | `MIT OR Apache-2.0` | transitive |
| `log` | `0.4.35` | `MIT OR Apache-2.0` | transitive |
| `matchers` | `0.2.0` | `MIT` | transitive |
| `memchr` | `2.8.4` | `Unlicense OR MIT` | transitive |
| `mio` | `1.2.6` | `MIT` | transitive |
| `nu-ansi-term` | `0.50.3` | `MIT` | transitive |
| `num-traits` | `0.2.19` | `MIT OR Apache-2.0` | transitive |
| `once_cell` | `1.21.4` | `MIT OR Apache-2.0` | transitive |
| `once_cell_polyfill` | `1.70.2` | `MIT OR Apache-2.0` | transitive |
| `pastey` | `0.2.4` | `MIT OR Apache-2.0` | transitive |
| `percent-encoding` | `2.3.2` | `MIT OR Apache-2.0` | transitive |
| `pin-project-lite` | `0.2.19` | `Apache-2.0 OR MIT` | transitive |
| `portable-atomic` | `1.15.0` | `Apache-2.0 OR MIT` | transitive |
| `portable-atomic-util` | `0.2.8` | `Apache-2.0 OR MIT` | transitive |
| `ppv-lite86` | `0.2.21` | `MIT OR Apache-2.0` | transitive |
| `proc-macro2` | `1.0.113` | `MIT OR Apache-2.0` | transitive |
| `quote` | `1.0.47` | `MIT OR Apache-2.0` | transitive |
| `r-efi` | `5.3.0` | `MIT OR Apache-2.0 OR LGPL-2.1-or-later` | transitive |
| `r-efi` | `7.2.0` | `MIT OR Apache-2.0 OR LGPL-2.1-or-later` | transitive |
| `rand_chacha` | `0.9.0` | `MIT OR Apache-2.0` | transitive |
| `rand_core` | `0.9.5` | `MIT OR Apache-2.0` | transitive |
| `ref-cast` | `1.0.27` | `MIT OR Apache-2.0` | transitive |
| `ref-cast-impl` | `1.0.27` | `MIT OR Apache-2.0` | transitive |
| `regex-automata` | `0.4.19` | `MIT OR Apache-2.0` | transitive |
| `regex-syntax` | `0.8.12` | `MIT OR Apache-2.0` | transitive |
| `rmcp-macros` | `3.17.1` | `Apache-2.0` | transitive |
| `rustversion` | `1.0.23` | `MIT OR Apache-2.0` | transitive (build) |
| `schemars_derive` | `1.2.3` | `MIT` | transitive |
| `serde_core` | `1.0.230` | `MIT OR Apache-2.0` | transitive |
| `serde_derive` | `1.0.230` | `MIT OR Apache-2.0` | transitive |
| `serde_derive_internals` | `0.30.0` | `MIT OR Apache-2.0` | transitive |
| `sha2` | `0.11.3` | `MIT OR Apache-2.0` | transitive |
| `sharded-slab` | `0.1.7` | `MIT` | transitive |
| `signal-hook-registry` | `1.4.9` | `MIT OR Apache-2.0` | transitive |
| `slab` | `0.4.12` | `MIT` | transitive |
| `smallvec` | `1.16.7` | `MIT OR Apache-2.0` | transitive |
| `socket2` | `0.6.7` | `MIT OR Apache-2.0` | transitive |
| `strsim` | `0.11.1` | `MIT` | transitive |
| `syn` | `2.0.119` | `MIT OR Apache-2.0` | transitive |
| `syn` | `3.0.12` | `MIT OR Apache-2.0` | transitive |
| `thiserror-impl` | `2.0.27` | `MIT OR Apache-2.0` | transitive |
| `thread_local` | `1.1.10` | `MIT OR Apache-2.0` | transitive |
| `tinyvec` | `1.13.3` | `Zlib OR Apache-2.0 OR MIT` | transitive |
| `tokio-macros` | `2.7.2` | `MIT` | transitive |
| `tracing-attributes` | `0.1.32` | `MIT` | transitive |
| `tracing-core` | `0.1.37` | `MIT` | transitive |
| `tracing-log` | `0.2.0` | `MIT` | transitive |
| `typenum` | `1.20.1` | `MIT OR Apache-2.0` | transitive |
| `unicode-general-category` | `1.1.0` | `Apache-2.0` | transitive |
| `unicode-ident` | `1.0.27` | `(MIT OR Apache-2.0) AND Unicode-3.0` | transitive |
| `unicode-normalization` | `0.1.26` | `(MIT OR Apache-2.0) AND Unicode-3.0` | transitive |
| `utf8parse` | `0.2.2` | `Apache-2.0 OR MIT` | transitive |
| `valuable` | `0.1.1` | `MIT` | transitive |
| `version_check` | `0.9.5` | `MIT/Apache-2.0` | transitive (build) |
| `wasi` | `0.11.1+wasi-snapshot-preview1` | `Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT` | transitive |
| `wasip2` | `1.0.4+wasi-0.2.12` | `Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT` | transitive |
| `wasm-bindgen` | `0.2.131` | `MIT OR Apache-2.0` | transitive |
| `wasm-bindgen-macro` | `0.2.131` | `MIT OR Apache-2.0` | transitive |
| `wasm-bindgen-macro-support` | `0.2.131` | `MIT OR Apache-2.0` | transitive |
| `wasm-bindgen-shared` | `0.2.131` | `MIT OR Apache-2.0` | transitive |
| `windows-link` | `0.101.0` | `MIT OR Apache-2.0` | transitive |
| `windows-link` | `0.2.1` | `MIT OR Apache-2.0` | transitive |
| `wit-bindgen` | `0.57.1` | `Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT` | transitive |
| `zerocopy` | `0.8.66` | `BSD-2-Clause OR Apache-2.0 OR MIT` | transitive |
| `zerocopy-derive` | `0.8.66` | `BSD-2-Clause OR Apache-2.0 OR MIT` | transitive |
| `zmij` | `1.0.23` | `MIT` | transitive |

## Collected Upstream Copyright Notices

Verbatim copyright lines extracted from upstream `LICENSE*`, `COPYING*`, `UNLICENSE*`, and `COPYRIGHT*` files (Apache-2.0 Appendix placeholders such as `[yyyy] [name of copyright owner]` omitted).

### JavaScript Packages (Runtime, Bundled, and Codegen-Inlined)

- **`preact` `10.29.8`** (`MIT`): Copyright (c) 2015-present Jason Miller
- **`vite` `7.3.8`** (`MIT`): Copyright (c) 2019-present, VoidZero Inc. and Vite contributors
- **`ajv` `8.21.0`** (`MIT`): Copyright (c) 2015-2021 Evgeny Poberezkin
- **`fast-deep-equal` `3.1.5`** (`MIT`): Copyright (c) 2017 Evgeny Poberezkin
- **`ajv-formats` `3.0.1`** (`MIT`): Copyright (c) 2020 Evgeny Poberezkin

### Rust Crates (138 total)

- **`aho-corasick` `1.1.5`** (`Unlicense OR MIT`): Copyright (c) 2015 Andrew Gallant
- **`anstream` `1.0.1`** (`MIT OR Apache-2.0`): Copyright Individual contributors; Copyright (c) Individual contributors
- **`anstyle` `1.0.15`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`anstyle-parse` `1.0.1`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`anstyle-query` `1.1.6`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`anstyle-wincon` `3.0.12`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`autocfg` `1.5.2`** (`Apache-2.0 OR MIT`): Copyright (c) 2018 Josh Stone
- **`base64` `0.23.1`** (`MIT OR Apache-2.0`): Copyright (c) 2025 Alice Maz, Marshall Pierce
- **`block-buffer` `0.10.4`** (`MIT OR Apache-2.0`): Copyright (c) 2018-2019 The RustCrypto Project Developers
- **`block-buffer` `0.12.3`** (`MIT OR Apache-2.0`): Copyright (c) 2018-2025 The RustCrypto Project Developers
- **`bumpalo` `3.20.4`** (`MIT OR Apache-2.0`): Copyright (c) 2019 Nick Fitzgerald
- **`bytes` `1.12.2`** (`MIT`): Copyright (c) 2018 Carl Lerche
- **`cfg-if` `1.0.5`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`chrono` `0.4.46`** (`MIT OR Apache-2.0`): Copyright (c) 2014, Kang Seonghoon.
- **`clap` `4.6.10`** (`MIT OR Apache-2.0`): Copyright Individual contributors; Copyright (c) Individual contributors
- **`clap_builder` `4.6.10`** (`MIT OR Apache-2.0`): Copyright Individual contributors; Copyright (c) Individual contributors
- **`clap_derive` `4.6.9`** (`MIT OR Apache-2.0`): Copyright Individual contributors; Copyright (c) Individual contributors
- **`clap_lex` `1.1.2`** (`MIT OR Apache-2.0`): Copyright Individual contributors; Copyright (c) Individual contributors
- **`colorchoice` `1.0.6`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`const-oid` `0.10.3`** (`Apache-2.0 OR MIT`): Copyright (c) 2020-2026 The RustCrypto Project Developers
- **`cpufeatures` `0.2.17`** (`MIT OR Apache-2.0`): Copyright (c) 2020-2025 The RustCrypto Project Developers
- **`cpufeatures` `0.3.2`** (`MIT OR Apache-2.0`): Copyright (c) 2020-2026 The RustCrypto Project Developers
- **`crypto-common` `0.1.7`** (`MIT OR Apache-2.0`): Copyright (c) 2021 RustCrypto Developers
- **`crypto-common` `0.2.2`** (`MIT OR Apache-2.0`): Copyright (c) 2021-2026 RustCrypto Developers
- **`darling` `0.24.1`** (`MIT`): Copyright (c) 2017 Ted Driggs
- **`darling_core` `0.24.1`** (`MIT`): Copyright (c) 2017 Ted Driggs
- **`darling_macro` `0.24.1`** (`MIT`): Copyright (c) 2017 Ted Driggs
- **`digest` `0.10.7`** (`MIT OR Apache-2.0`): Copyright (c) 2017 Artyom Pavlov
- **`digest` `0.11.3`** (`MIT OR Apache-2.0`): Copyright (c) 2017-2025 RustCrypto Developers; Copyright (c) 2017 Artyom Pavlov
- **`equivalent` `1.0.3`** (`Apache-2.0 OR MIT`): Copyright (c) 2016--2023
- **`errno` `0.3.15`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Chris Wong
- **`futures` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-channel` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-core` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-executor` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-io` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-macro` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-sink` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-task` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`futures-util` `0.3.34`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Alex Crichton; Copyright (c) 2017 The Tokio Authors
- **`generic-array` `0.14.7`** (`MIT`): Copyright (c) 2015 Bartłomiej Kamiński
- **`getrandom` `0.3.4`** (`MIT OR Apache-2.0`): Copyright (c) 2018-2025 The rust-random Project Developers; Copyright (c) 2014 The Rust Project Developers
- **`getrandom` `0.4.4`** (`MIT OR Apache-2.0`): Copyright (c) 2018-2026 The rust-random Project Developers; Copyright (c) 2014 The Rust Project Developers
- **`hashbrown` `0.17.2`** (`MIT OR Apache-2.0`): Copyright (c) 2016 Amanieu d'Antras
- **`heck` `0.5.0`** (`MIT OR Apache-2.0`): Copyright (c) 2015 The Rust Project Developers
- **`hex` `0.4.3`** (`MIT OR Apache-2.0`): Copyright (c) 2013-2014 The Rust Project Developers.; Copyright (c) 2015-2020 The rust-hex Developers
- **`hmac` `0.12.1`** (`MIT OR Apache-2.0`): Copyright (c) 2017 Artyom Pavlov
- **`hybrid-array` `0.4.16`** (`MIT OR Apache-2.0`): Copyright (c) 2022-2026 The RustCrypto Project Developers
- **`indexmap` `2.15.0`** (`Apache-2.0 OR MIT`): Copyright (c) 2016--2017
- **`is_terminal_polyfill` `1.70.2`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`jiff` `1.1.1`** (`Unlicense OR MIT`): Copyright (c) 2015 Andrew Gallant
- **`jiff-core` `1.1.1`** (`Unlicense OR MIT`): Copyright (c) 2015 Andrew Gallant
- **`jiff-static` `1.1.1`** (`Unlicense OR MIT`): Copyright (c) 2015 Andrew Gallant
- **`js-sys` `0.3.108`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`libc` `0.2.192`** (`MIT OR Apache-2.0`): Copyright (c) The Rust Project Developers
- **`log` `0.4.35`** (`MIT OR Apache-2.0`): Copyright (c) 2014 The Rust Project Developers
- **`matchers` `0.2.0`** (`MIT`): Copyright (c) 2019 Eliza Weisman
- **`memchr` `2.8.4`** (`Unlicense OR MIT`): Copyright (c) 2015 Andrew Gallant
- **`mio` `1.2.6`** (`MIT`): Copyright (c) 2014 Carl Lerche and other MIO contributors
- **`nu-ansi-term` `0.50.3`** (`MIT`): Copyright (c) 2014 Benjamin Sago; Copyright (c) 2021-2022 The Nushell Project Developers
- **`num-traits` `0.2.19`** (`MIT OR Apache-2.0`): Copyright (c) 2014 The Rust Project Developers
- **`once_cell_polyfill` `1.70.2`** (`MIT OR Apache-2.0`): Copyright (c) Individual contributors
- **`percent-encoding` `2.3.2`** (`MIT OR Apache-2.0`): Copyright (c) 2013-2025 The rust-url developers
- **`ppv-lite86` `0.2.21`** (`MIT OR Apache-2.0`): Copyright 2019 The CryptoCorrosion Contributors; Copyright (c) 2019 The CryptoCorrosion Contributors
- **`rand` `0.9.5`** (`MIT OR Apache-2.0`): Copyright 2018 Developers of the Rand project; Copyright (c) 2014 The Rust Project Developers
- **`rand_chacha` `0.9.0`** (`MIT OR Apache-2.0`): Copyright 2018 Developers of the Rand project; Copyright (c) 2014 The Rust Project Developers
- **`rand_core` `0.9.5`** (`MIT OR Apache-2.0`): Copyright 2018 Developers of the Rand project; Copyright (c) 2014 The Rust Project Developers
- **`regex-automata` `0.4.19`** (`MIT OR Apache-2.0`): Copyright (c) 2014 The Rust Project Developers
- **`regex-syntax` `0.8.12`** (`MIT OR Apache-2.0`): Copyright (c) 2014 The Rust Project Developers
- **`rmcp` `3.17.1`** (`Apache-2.0`): Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.
- **`rmcp-macros` `3.17.1`** (`Apache-2.0`): Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.
- **`schemars` `1.2.3`** (`MIT`): Copyright (c) 2019 Graham Esau
- **`schemars_derive` `1.2.3`** (`MIT`): Copyright (c) 2019 Graham Esau
- **`sha2` `0.10.9`** (`MIT OR Apache-2.0`): Copyright (c) 2006-2009 Graydon Hoare; Copyright (c) 2009-2013 Mozilla Foundation; Copyright (c) 2016 Artyom Pavlov
- **`sha2` `0.11.3`** (`MIT OR Apache-2.0`): Copyright (c) 2016-2026 The RustCrypto Project Developers; Copyright (c) 2016 Artyom Pavlov; Copyright (c) 2009-2013 Mozilla Foundation; Copyright (c) 2006-2009 Graydon Hoare
- **`sharded-slab` `0.1.7`** (`MIT`): Copyright (c) 2019 Eliza Weisman
- **`signal-hook-registry` `1.4.9`** (`MIT OR Apache-2.0`): Copyright (c) 2017 tokio-jsonrpc developers
- **`slab` `0.4.12`** (`MIT`): Copyright (c) 2019 Carl Lerche
- **`smallvec` `1.16.7`** (`MIT OR Apache-2.0`): Copyright (c) 2018 The Servo Project Developers
- **`socket2` `0.6.7`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`strsim` `0.11.1`** (`MIT`): Copyright (c) 2015 Danny Guo; Copyright (c) 2016 Titus Wormer <tituswormer@gmail.com>; Copyright (c) 2018 Akash Kurdekar
- **`subtle` `2.6.1`** (`BSD-3-Clause`): Copyright (c) 2016-2017 Isis Agora Lovecruft, Henry de Valence. All rights reserved.; Copyright (c) 2016-2024 Isis Agora Lovecruft. All rights reserved.
- **`thread_local` `1.1.10`** (`MIT OR Apache-2.0`): Copyright (c) 2016 The Rust Project Developers
- **`tinyvec` `1.13.3`** (`Zlib OR Apache-2.0 OR MIT`): Copyright (c) 2019 Daniel "Lokathor" Gee.
- **`tokio` `1.55.1`** (`MIT`): Copyright (c) Tokio Contributors
- **`tokio-macros` `2.7.2`** (`MIT`): Copyright (c) 2019 Yoshua Wuyts; Copyright (c) Tokio Contributors
- **`tokio-util` `0.7.20`** (`MIT`): Copyright (c) Tokio Contributors
- **`tracing` `0.1.45`** (`MIT`): Copyright (c) 2019 Tokio Contributors
- **`tracing-attributes` `0.1.32`** (`MIT`): Copyright (c) 2019 Tokio Contributors
- **`tracing-core` `0.1.37`** (`MIT`): Copyright (c) 2019 Tokio Contributors
- **`tracing-log` `0.2.0`** (`MIT`): Copyright (c) 2019 Tokio Contributors
- **`tracing-subscriber` `0.3.24`** (`MIT`): Copyright (c) 2019 Tokio Contributors
- **`typenum` `1.20.1`** (`MIT OR Apache-2.0`): Copyright 2014 Paho Lurie-Gregg; Copyright (c) 2014 Paho Lurie-Gregg
- **`unicode-ident` `1.0.27`** (`(MIT OR Apache-2.0) AND Unicode-3.0`): Copyright © 1991-2023 Unicode, Inc.
- **`unicode-normalization` `0.1.26`** (`(MIT OR Apache-2.0) AND Unicode-3.0`): Copyright (c) 2015 The Rust Project Developers; Copyright © 1991-2023 Unicode, Inc.
- **`utf8parse` `0.2.2`** (`Apache-2.0 OR MIT`): Copyright (c) 2016 Joe Wilm
- **`uuid` `1.30.0`** (`Apache-2.0 OR MIT`): Copyright (c) 2014 The Rust Project Developers; Copyright (c) 2018 Ashley Mannix, Christopher Armstrong, Dylan DPC, Hunar Roop Kahlon
- **`version_check` `0.9.5`** (`MIT/Apache-2.0`): Copyright (c) 2017-2018 Sergio Benitez
- **`wasm-bindgen` `0.2.131`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`wasm-bindgen-macro` `0.2.131`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`wasm-bindgen-macro-support` `0.2.131`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`wasm-bindgen-shared` `0.2.131`** (`MIT OR Apache-2.0`): Copyright (c) 2014 Alex Crichton
- **`windows-link` `0.101.0`** (`MIT OR Apache-2.0`): Copyright (c) Microsoft Corporation.
- **`windows-link` `0.2.1`** (`MIT OR Apache-2.0`): Copyright (c) Microsoft Corporation.
- **`windows-sys` `0.61.2`** (`MIT OR Apache-2.0`): Copyright (c) Microsoft Corporation.
- **`zerocopy` `0.8.66`** (`BSD-2-Clause OR Apache-2.0 OR MIT`): Copyright 2023 The Fuchsia Authors; Copyright 2019 The Fuchsia Authors.
- **`zerocopy-derive` `0.8.66`** (`BSD-2-Clause OR Apache-2.0 OR MIT`): Copyright 2023 The Fuchsia Authors; Copyright 2019 The Fuchsia Authors.

**Crates whose upstream license files contain no explicit copyright line (31 of 138):** `dyn-clone` `1.0.20`, `ident_case` `1.0.1`, `itoa` `1.0.19`, `lazy_static` `1.5.1`, `once_cell` `1.21.4`, `pastey` `0.2.4`, `pin-project-lite` `0.2.19`, `portable-atomic` `1.15.0`, `portable-atomic-util` `0.2.8`, `proc-macro2` `1.0.113`, `quote` `1.0.47`, `r-efi` `5.3.0`, `r-efi` `7.2.0`, `ref-cast` `1.0.27`, `ref-cast-impl` `1.0.27`, `rustversion` `1.0.23`, `serde` `1.0.230`, `serde_core` `1.0.230`, `serde_derive` `1.0.230`, `serde_derive_internals` `0.30.0`, `serde_json` `1.0.157`, `syn` `2.0.119`, `syn` `3.0.12`, `thiserror` `2.0.27`, `thiserror-impl` `2.0.27`, `unicode-general-category` `1.1.0`, `valuable` `0.1.1`, `wasi` `0.11.1+wasi-snapshot-preview1`, `wasip2` `1.0.4+wasi-0.2.12`, `wit-bindgen` `0.57.1`, `zmij` `1.0.23`. (`r-efi` `5.3.0`/`7.2.0` declare their triple license in `AUTHORS` and `Cargo.toml`; `valuable` `0.1.1` declares MIT in `README.md` and `Cargo.toml`; all three omit standalone `LICENSE*` files in the published crate tarball.)

## Full License Texts

Deduplicated full texts taken verbatim from upstream crate/package license files.

### 1. MIT License

Applies to MIT-licensed and MIT-dual-licensed crates and packages listed above (including `preact`, `vite`, `ajv`, `ajv-formats`, `fast-deep-equal`, `schemars`, `tokio`, `tokio-util`, `tracing`, `tracing-subscriber`, legacy un-relicensed `rmcp` / `rmcp-macros` contributions, and dual-licensed crates under the MIT option). Replace `<year> <copyright holder(s)>` with the per-package notice in [Collected Upstream Copyright Notices](#collected-upstream-copyright-notices).

```text
MIT License

Copyright (c) <year> <copyright holder(s)>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 2. Apache License, Version 2.0

Applies to `rmcp`, `rmcp-macros`, `unicode-general-category`, and dual/tri-licensed crates elected under Apache-2.0. The upstream `rmcp` / `rmcp-macros` licensing transition preamble is reproduced verbatim immediately before the license text:

```text
The MCP project is undergoing a licensing transition from the MIT License to the Apache License, Version 2.0 ("Apache-2.0"). All new code and specification contributions to the project are licensed under Apache-2.0. Documentation contributions (excluding specifications) are licensed under CC-BY-4.0.

Contributions for which relicensing consent has been obtained are licensed under Apache-2.0. Contributions made by authors who originally licensed their work under the MIT License and who have not yet granted explicit permission to relicense remain licensed under the MIT License.

No rights beyond those granted by the applicable original license are conveyed for such contributions.
```

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "{}"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright {yyyy} {name of copyright owner}

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

> **CC-BY-4.0 Documentation Notice (`rmcp`, `rmcp-macros`):** Creative Commons Attribution 4.0 International (CC-BY-4.0)  Documentation in this project (excluding specifications) is licensed under CC-BY-4.0. See https://creativecommons.org/licenses/by/4.0/legalcode for the full license text.

### 3. LLVM Exceptions to the Apache 2.0 License

Applies alongside Apache-2.0 to `wasi` (`0.11.1+wasi-snapshot-preview1`), `wasip2` (`1.0.4+wasi-0.2.12`), and `wit-bindgen` (`0.57.1`) (verbatim from `wasi-0.11.1+wasi-snapshot-preview1/LICENSE-Apache-2.0_WITH_LLVM-exception`):

```text
--- LLVM Exceptions to the Apache 2.0 License ----

As an exception, if, as a result of your compiling your source code, portions
of this Software are embedded into an Object form of such source code, you
may redistribute such embedded portions in such Object form without complying
with the conditions of Sections 4(a), 4(b) and 4(d) of the License.

In addition, if you combine or link compiled forms of this Software with
software that is licensed under the GPLv2 ("Combined Software") and if a
court of competent jurisdiction determines that the patent provision (Section
3), the indemnity provision (Section 9) or other Section of the License
conflicts with the conditions of the GPLv2, you may retroactively and
prospectively choose to deem waived or otherwise exclude such Section(s) of
the License, but only in their entirety and only with respect to the Combined
Software.
```

### 4. BSD 3-Clause License (`subtle`)

Applies to `subtle` (`2.6.1`) (verbatim from `subtle-2.6.1/LICENSE`):

```text
Copyright (c) 2016-2017 Isis Agora Lovecruft, Henry de Valence. All rights reserved.
Copyright (c) 2016-2024 Isis Agora Lovecruft. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

1. Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS
IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A
PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### 5. BSD 2-Clause License (`zerocopy`, `zerocopy-derive`)

Applies to `zerocopy` (`0.8.66`) and `zerocopy-derive` (`0.8.66`) under the BSD-2-Clause option (verbatim from `zerocopy-0.8.66/LICENSE-BSD`):

```text
Copyright 2019 The Fuchsia Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### 6. Zlib License (`tinyvec`)

Applies to `tinyvec` (`1.13.3`) under the Zlib option (verbatim from `tinyvec-1.13.3/LICENSE-ZLIB.md`):

```text
Copyright (c) 2019 Daniel "Lokathor" Gee.

This software is provided 'as-is', without any express or implied warranty. In no event will the authors be held liable for any damages arising from the use of this software.

Permission is granted to anyone to use this software for any purpose, including commercial applications, and to alter it and redistribute it freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim that you wrote the original software. If you use this software in a product, an acknowledgment in the product documentation would be appreciated but is not required.

2. Altered source versions must be plainly marked as such, and must not be misrepresented as being the original software.

3. This notice may not be removed or altered from any source distribution.
```

### 7. Unicode License v3 (`Unicode-3.0`)

Applies to `unicode-ident` (`1.0.27`) and `unicode-normalization` (`0.1.26`) (combined as `(MIT OR Apache-2.0) AND Unicode-3.0`; verbatim from `unicode-ident-1.0.27/LICENSE-UNICODE`):

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2023 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```

### 8. The Unlicense

Applies to `aho-corasick` (`1.1.5`), `jiff` (`1.1.1`), `jiff-core` (`1.1.1`), `jiff-static` (`1.1.1`), and `memchr` (`2.8.4`) under the Unlicense option (verbatim from `aho-corasick-1.1.5/UNLICENSE`):

```text
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <http://unlicense.org/>
```

## Design Inspirations & Pattern References

The architecture draws selectively from publicly documented, permissively licensed open-source patterns (re-implemented from scratch, no verbatim source copying):

- **BrowserMCP (Apache-2.0):** Referenced for the CDP focus-emulation pattern used to keep interaction reliability consistent without hijacking the user's active OS window.
- **MIT-licensed MCP & CDP browser-bridge references:** Referenced for general architectural ideas such as compact accessibility element refs (`@eN`), on-demand `chrome.debugger` attachment lifecycles, and human-in-the-loop pause/resume ergonomics.

## Trademarks

Google Chrome, Chromium, Chrome for Testing, and Chrome Web Store are trademarks of Google LLC. Microsoft Edge is a trademark of Microsoft Corporation. Brave is a trademark of Brave Software, Inc. macOS is a trademark of Apple Inc. Windows is a trademark of Microsoft Corporation. Linux is the registered trademark of Linus Torvalds. All trademarks are referenced solely for compatibility documentation.
