# TwinCAT Source Code Visualizer (`v1.0.0`)

Interactive spatial diagram visualizer for **Beckhoff TwinCAT 3** Structured Text (`.TcPOU`, `.TcDUT`, `.TcGVL`, `.TcIO`) inside **Visual Studio 2022** and **Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`)** by **NamPhanDuy-Automation**.

Built to help PLC engineers inspect architecture, trace call flows, inspect variables, and review **AI-generated TwinCAT code** visually rather than jumping across dozens of XML/text tabs.

## Key Features
- **3-Layer Architecture (`core-rust` + `web-ui` + thin IDE host)**:
  - **Rust Static-Analysis Sidecar (`tc-visualizer-core.exe`)**: Parallel `.plcproj`/`.tsproj`/`.sln`/TwinCAT XML parsing (`roxmltree` + `rayon`), `LineMap` virtual-to-physical line tracking, unified `notify` + `workspace/syncFiles` incremental sync queue (`180 ms` sliding debounce emitting `workspace/objectsUpdated`), and JSON-RPC 2.0 over `stdio`.
  - **GPU-Accelerated TypeScript + Vite Canvas (`web-ui/`, zero runtime deps)**: `translate3d` pan/zoom, Semantic Zoom LOD (`< 45%` compact cards, `< 50%` hidden edge labels), **pure TS Port-Aware Sugiyama Auto Layout**, **OVG + A\* + Left-Edge Orthogonal Edge Router** (`SmoothStep` / `Bezier`, 3 relation styles for `call`/`extends`/`implements`, `6px` Port Spreading, `4px` crossing gaps, Elastic Scroll Sliding, and 1-axis segment dragging with `dblclick` reset), unified `Segoe UI` chrome / monospace code typography (`tab-size: 4` matching TwinCAT 3 IDE), and Canvas JSON v2 persistence.
  - **Thin VS 2022 / TcXaeShell 64Bit VSIX Host (`hosts/vs2022-vsix/`)**: Starts on demand when the Tool Window is opened, releases `WebView2` on close and releases folder locks on Solution close, tracks dirty TwinCAT editor tabs (`*`) with `OnAfterSave` sync, saves Canvas JSON v2 (`Ctrl+S`) or dirty TwinCAT PLC files only (`Ctrl+Shift+S`), and bridges IDE navigation and native dialogs.
- **Variable Inspector Tooltip**: Hover 250 ms on any identifier in `.tc-code-body` to see `name : typeName := initialValue`, `scope` (local / member / inherited `EXTENDS` / `STRUCT` or `UNION` field / `GVL` / `ENUM`), `declaredIn`, doc comments, and quick **Open Definition / Open Type / Find Refs** actions.
- **Declaration-Anchored Expansion, Multi-Select & Downstream Cascade**:
  - Double-click / press `F12` / right-click **`Open Definition (F12)`** inside `.tc-code-body` to follow calls, right-click a card header → **`Go to Definition (IDE)`** to jump in Visual Studio / TcXaeShell, or click **`Expand`** (1 dependency level) anchored to exact `VAR` declaration lines (including collapsed `VAR` pills) or `EXTENDS`/`IMPLEMENTS` headers.
  - **`Ctrl + Click` Multi-Select & Occluded-Edge Promotion**: Hold `Ctrl` + Left-Click anywhere on cards to toggle multi-selection; incident edges (for 1 selected card) or edges strictly connecting selected cards (for 2+ selected cards) render on the foreground layer above covering cards until deselected (`Esc`, clicking empty canvas, or normal click).
  - **`Shift + Drag` Marquee & Group Operations**: Hold `Shift` + Left-Drag to box-select intersected cards (`Ctrl+Shift+Drag` additive). Group `Link Open`, `Clear Link`, `Close` (`×` / `Close Selected` / `Delete`), and group header dragging operate across selected cards.
  - **Downstream Selection & Cascade Close**: Double-click any card's header to select it and all downstream linked cards on canvas; closing that root card closes the entire selected subgraph (`Esc` or clicking empty canvas clears selection).
  - **Comments, Edge Labels & Bundled Refs Defaults, Single-Block `VAR` Collapse, Member Search, Resizable References, `Auto Layout` & `Clear View`**: Comments and focused edge label pills default to **Hidden** globally (`Comments: Hidden` and `Labels: Hidden` both highlighted when hidden), and **`Group Refs: Off`** keeps one clean active label/line per edge (toggling **`Group Refs: On`** appends `(+N)` to multi-occurrence pills with inactive-line dots and a flat line-selector popover), collapsing `VAR` merges all `VAR* ... END_VAR` sections in a card into one summary block, the Object Picker searches both root objects and nested members (`Method`, `Property`, `Get`, `Set`, `Action`, `Transition`), `Go to Definition (IDE)` opens root and member editor tabs in TcXaeShell/VS 2022 (never raw XML for solution files), the **References** drawer resizes vertically (`100px`–`70vh`) per session, **Auto Layout** arranges cards synchronously via pure TS Sugiyama layout (zero external runtime dependencies), and the high-contrast top-left floating controls (`2px` border) provide `Fit All`, `Auto Layout`, `Nodes`, `Save`, `Load`, and `Clear View`.
- **Beckhoff-Parity Find References & Link Open Windows**:
  - **Find References** distinguishes variables (`stVar`, `fbAxis`, `GVL.var`, `struct.field`) from types/symbols (`ST_*`, `FB_*`, `Method`), supports both click and dragged text selection, displays `References for <name>`, and updates existing `(source, target)` wires cleanly on **Open All on Canvas**.
  - **Link Open Windows** draws connections strictly between open cards (`Both` / `Outgoing` / `Incoming`).
- **Active Solution Indicator, Git Diff & GVL Badges**: Persistent `Solution: <name>` indicator in the bottom status bar, `[M]` / `[A]` Git status badges via `git status`, and `GVL R:` / `GVL W:` side-effect pills.

## Installation
> **Compatibility:** Targets **Visual Studio 2022 (`17.x`, `x64`)** and **Beckhoff TcXaeShell 64Bit (TwinCAT 3.1 Build 4026 / `17.x`, `amd64`)**. Legacy 32-bit TcXaeShell (Build 4024 / VS 2017–2019) is not supported by the `17.x` VSIX.

### Visual Studio 2022
Build or download `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix` and double-click it to install via Visual Studio VSIX Installer.

### Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`)
Because `TcXaeShell` runs as a Visual Studio 2022 Isolated Shell (`InIsolationMode=true`), extract the `.vsix` archive directly into its `Extensions` folder (run an elevated PowerShell 5.1 or PowerShell 7+ session after closing all `TcXaeShell` windows):
```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$vsix = "<path-to-repo>\hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix"
$dest = "C:\Program Files\Beckhoff\TcXaeShell\Common7\IDE\Extensions\TwinCAT.CodeVisualizer"
if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
[System.IO.Compression.ZipFile]::ExtractToDirectory($vsix, $dest)
$marker = "C:\Program Files\Beckhoff\TcXaeShell\Common7\IDE\Extensions\extensions.configurationchanged"
if (Test-Path -LiteralPath $marker) {
    (Get-Item -LiteralPath $marker).LastWriteTime = Get-Date
} else {
    New-Item -ItemType File -Path $marker -Force | Out-Null
}
```
Restart **TcXaeShell 64Bit** and open **Tools → TwinCAT Source Code Visualizer** (or **Tools → Visualize Active TwinCAT POU**).

## Documentation
- **[CHANGELOG.md](CHANGELOG.md)** — Detailed summary of all features and changes through `v1.0.0`.
- **[ATTRIBUTION.md](ATTRIBUTION.md)** — Conceptual inspirations, dependencies, and credits.
- **[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)** — Full third-party license texts and redistribution notices.
- **[LICENSE](LICENSE)** — MIT License.

## Prerequisites & Build

### Prerequisites
- **Rust**: `rustc` / `cargo` **>= 1.88**
- **Node.js**: **>= 22.6.0** (with `npm`)
- **Visual Studio 2022 (`17.x`)**: *Visual Studio extension development* workload (`MSBuild.exe` + VSSDK BuildTools) and `.NET Framework 4.7.2` Developer Pack

### One-Command Build & Verification (Windows PowerShell 5.1 / PowerShell 7+)
From the repository root, run:
```powershell
.\scripts\build.ps1
```
*(Optional flags: `-SkipTests` to skip Clippy and unit tests; `-Configuration Debug` for a Debug VSIX build.)*

Output `.vsix`: `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix`.

### Manual Step-by-Step Commands
1. **Rust clippy, tests & release binary**:
   ```powershell
   cargo clippy --all-targets --manifest-path core-rust/Cargo.toml -- -D warnings
   cargo test --manifest-path core-rust/Cargo.toml
   cargo build --release --manifest-path core-rust/Cargo.toml
   ```
2. **Web UI unit tests, typecheck & production bundle**:
   ```powershell
   npm --prefix web-ui ci
   npm --prefix web-ui test
   npm --prefix web-ui run build
   ```
   *(Run `npm --prefix web-ui run dev` for standalone browser fixture preview.)*
3. **VSIX package (`MSBuild`)**:
   ```powershell
   msbuild TwinCAT_SourceCodeVisualizer.sln /t:Restore
   msbuild TwinCAT_SourceCodeVisualizer.sln /p:Configuration=Release /p:Platform="Any CPU" /m
   ```

## License
Distributed under the **MIT License** ([LICENSE](LICENSE)); third-party component notices are included in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
