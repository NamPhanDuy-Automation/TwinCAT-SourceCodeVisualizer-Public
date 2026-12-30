# Attribution & Credits

This document records the libraries, dependencies, and conceptual references used in **TwinCAT Source Code Visualizer (`v1.1.1`)**.

All active source code in `core-rust/`, `web-ui/`, `hosts/vs2022-vsix/`, and `hosts/vscode-ext/` is original and licensed under the **MIT License** ([LICENSE](LICENSE)). Full third-party license texts and redistribution notices bundled with the extension are provided in **[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)**. The earlier `v0.1.3` prototype that reused LGPL-3.0 `web_visualizer/` and `jsstitcher/` was completely retired and replaced with an original MIT implementation.

---

## 1. Conceptual & Architectural References (Studied, Not Copied)

### A. `DarkTrick/SourceCodeVisualizer` & `itnccuong/SourceCodeVisualizer`
- **Role**: Studied during `v0.1.x` for spatial code-window workflow concepts (on-demand expansion, outline cards, JSON canvas persistence). Replaced completely in `v0.2.0` with an original TypeScript + Vite implementation (`web-ui/`) and Rust backend (`core-rust/`).

### B. `Roald87/TcBlack`
- **Repository**: https://github.com/Roald87/TcBlack (**MIT**)
- **How it informed this project**: Referenced for Visual Studio Extension (`.vsix`) structure targeting TwinCAT 3 (`source.extension.vsixmanifest`, `AsyncPackage`, `.vsct` command table patterns, and `EnvDTE` interop).

### C. `Zeugwerk/Plaincat` (Archived PoC)
- **Repository**: https://github.com/Zeugwerk/Plaincat
- **How it informed this project**: Referenced conceptually to understand TwinCAT `.plcproj` and `.TcPOU` XML layouts (`<Declaration>` / `<Implementation><ST>`).

### D. `etchpad.dev`
- **Website**: https://etchpad.dev
- **How it informed this project**: Inspired the AI-review workflow additions (Git diff highlighting, multi-level auto-expand, and GVL side-effect badges) aimed at helping engineers review AI-generated code spatially.

---

## 2. Rust Dependencies (`core-rust/Cargo.toml`)

| Crate | Purpose | License |
| --- | --- | --- |
| `serde`, `serde_json` | JSON-RPC 2.0 & DTO serialization | MIT / Apache-2.0 |
| `roxmltree` | Fast zero-copy TwinCAT XML parsing | MIT / Apache-2.0 |
| `rayon` | Parallel file parsing across PLC projects | MIT / Apache-2.0 |
| `notify` | Filesystem watching (`180 ms` sliding debounce, `1000 ms` max cap) | CC0-1.0 |

---

## 3. Frontend Build Tooling (`web-ui/package.json`)

| Package | Purpose | License |
| --- | --- | --- |
| `typescript` | Type checking (devDependency only) | Apache-2.0 |
| `vite` | Production bundler (devDependency only) | MIT |

The runtime `web-ui/dist/` bundle has **zero external runtime JS/CSS dependencies** (100% pure TypeScript, MIT licensed — built-in ST tokenizer, pure TS Sugiyama auto layout, OVG/SVG edge overlay, and GPU viewport), and bundles the offline **JetBrains Mono `2.304`** WOFF2 code font (`Regular 400`, `Medium 500`, `Italic 400`) under the **SIL Open Font License 1.1** (see [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)).

---

## 4. NuGet Dependencies (`hosts/vs2022-vsix/`)

| Package | Purpose | License |
| --- | --- | --- |
| `Newtonsoft.Json` (13.0.3) | JSON-RPC message parsing & forwarding | MIT |
| `Microsoft.VisualStudio.SDK` (17.12.40392) | Visual Studio `AsyncPackage`, `ToolWindowPane`, `EnvDTE` | Microsoft Software License |
| `Microsoft.VSSDK.BuildTools` (17.14.2120) | VSIX & `.vsct` build toolchain | Microsoft Software License |
| `Microsoft.Web.WebView2` (1.0.2903.40) | Embedded Edge Chromium WebView2 host control | BSD-3-Clause (see [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)) |

---

## 5. VS Code Extension Tooling (`hosts/vscode-ext/package.json`)

The VS Code Extension host has **zero runtime npm dependencies**. Only development and packaging tools are used:

| Package | Purpose | License |
| --- | --- | --- |
| `typescript` | Compilation to CommonJS (`out/`) | Apache-2.0 |
| `@types/vscode` | VS Code Extension API type definitions | MIT |
| `@types/node` | Node.js runtime type definitions | MIT |
| `@vscode/vsce` | `.vsix` packaging CLI (invoked via `npx`) | MIT |
