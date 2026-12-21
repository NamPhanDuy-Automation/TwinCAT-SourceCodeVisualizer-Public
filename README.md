# TwinCAT Source Code Visualizer (`v1.0.0`)

Interactive spatial diagram visualizer for **Beckhoff TwinCAT 3** Structured Text (`.TcPOU`, `.TcDUT`, `.TcGVL`, `.TcIO`) inside **Visual Studio 2022 (`17.x`, x64)** and **Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`)**.

100% **read-only static analysis** — no ADS connection or live PLC runtime required. The extension starts on demand (`0 MB` idle overhead until opened), releases WebView2 when closed, and releases folder locks immediately when a solution closes.

![OOP Architecture Overview & Auto Layout](assets/demo/01-overview-and-layout.png)

## Highlights

- **OOP & Call-Graph Visualization**: Renders `.TcPOU`, `.TcIO`, `.TcDUT`, and `.TcGVL` cards with distinct orthogonal (`SmoothStep`) or `Bezier` edges — solid arrows for calls/references, dashed hollow arrows for `EXTENDS`, and dotted hollow arrows for `IMPLEMENTS`.
- **Port-Aware Sugiyama Auto Layout & OVG Routing**: Arranges cards with zero overlap, spreads ports cleanly along code lines, separates parallel corridors, and switches smoothly to compact LOD below `45%` zoom.
- **Bundled Multi-Reference Popover (`Group Refs`)**: Toggle `Group Refs: On` (with `Labels: Shown`) to group repeated references between a card pair into a clickable `(+N)` pill with secondary gutter dots and one-click line jumping.

![Group Refs Popover](assets/demo/02-group-refs-popover.png)

- **Static Variable Inspector & Project-Wide Find References**: Hover any identifier in a code card for type, scope, initial value, declaration site, and doc comments; run `Find Refs` (distinguishing variable instances from types/POUs) in the resizable bottom drawer.

![Variable Inspector Tooltip and Find References](assets/demo/03-inspect-and-refs.png)

- **IDE Live Sync & Ergonomics**: Tracks unsaved TwinCAT editor tabs (`*`) and syncs changes in place on save without disturbing card layout or scroll position, collapses `VAR` blocks into a single summary pill, shows `[M]`/`[A]` Git status and `GVL R:`/`GVL W:` badges, and saves/restores Canvas JSON v2.

## Quick Install

> **Compatibility:** Visual Studio 2022 (`17.x`, `x64`) and Beckhoff TcXaeShell 64Bit (TwinCAT 3.1 Build 4026 / `17.x`, `amd64`). Legacy 32-bit TcXaeShell (Build 4024) is not supported.

### Visual Studio 2022
Build (or download) `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix` and double-click it to install via the Visual Studio VSIX Installer.

### Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`)
Close all `TcXaeShell` windows and run the following in an elevated PowerShell 5.1 or PowerShell 7+ prompt:

```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$vsix = "<path-to-vsix>\TwinCAT.CodeVisualizer.Vsix.vsix"
$dest = "C:\Program Files\Beckhoff\TcXaeShell\Common7\IDE\Extensions\TwinCAT.CodeVisualizer"
if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
[System.IO.Compression.ZipFile]::ExtractToDirectory($vsix, $dest)
$marker = "C:\Program Files\Beckhoff\TcXaeShell\Common7\IDE\Extensions\extensions.configurationchanged"
if (Test-Path -LiteralPath $marker) { (Get-Item -LiteralPath $marker).LastWriteTime = Get-Date } else { New-Item -ItemType File -Path $marker -Force | Out-Null }
```

Restart **TcXaeShell 64Bit** and open **Tools → TwinCAT Source Code Visualizer** (or **Tools → Visualize Active TwinCAT POU**).

## Quick Start

- **Navigate symbols**: Double-click any identifier inside a card's code body, press `F12`, or right-click → **Open Definition (F12)**; use the card header menu → **Go to Definition (IDE)** to jump to the TwinCAT editor tab.
- **Arrange & explore**: Use **Expand** (1 dependency level), **Link Open** (`Both` / `Outgoing` / `Incoming`), **Auto Layout**, and **Fit All**; hold `Ctrl+Click` or `Shift+Drag` to multi-select and operate on groups of cards.
- **Inspect multi-references**: Switch **Labels: Shown** + **Group Refs: On**, select a card, and click any `(+N)` edge pill to jump between reference lines.
- **Save shortcuts**: Press `Ctrl+S` to save/export the diagram (Canvas JSON v2); press `Ctrl+Shift+S` to save dirty TwinCAT PLC documents in the IDE and sync open cards in place.

## Build & Test from Source

**Prerequisites:** Rust (`cargo`) `>= 1.88`, Node.js `>= 22.6.0` (with `npm`), and Visual Studio 2022 (`17.x`) with the *Visual Studio extension development* workload and `.NET Framework 4.7.2` Developer Pack.

Run the end-to-end build, lint, and test pipeline from the repository root (PowerShell 5.1 & 7+):

```powershell
.\scripts\build.ps1
```

*(Optional: `-SkipTests` to skip Clippy and unit tests; `-Configuration Debug` for a Debug VSIX.)*  
Output VSIX: `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix`.

## Architecture & License

- **`core-rust/`**: Standalone Rust static-analysis sidecar (`tc-visualizer-core.exe`) — parallel TwinCAT XML & ST parser, `LineMap` coordinate tracker, debounced file watcher, and JSON-RPC 2.0 over `stdio`.
- **`web-ui/`**: Zero-runtime-dependency TypeScript + Vite canvas (GPU `translate3d` viewport, Sugiyama layout, OVG/SVG edge router, ST syntax highlighter, Canvas JSON v2).
- **`hosts/vs2022-vsix/`**: Thin `.NET Framework 4.7.2` Visual Studio / TcXaeShell VSIX host embedding Edge WebView2 and bridging IDE editor navigation, dirty-document tracking, and native dialogs.

Licensed under the **MIT License** ([LICENSE](LICENSE)). See [CHANGELOG.md](CHANGELOG.md), [ATTRIBUTION.md](ATTRIBUTION.md), and [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for release history and third-party notices.
