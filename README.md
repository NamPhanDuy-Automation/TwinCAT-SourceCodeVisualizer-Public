# TwinCAT Source Code Visualizer (`v1.1.1`)

Static interactive code-graph visualizer for **Beckhoff TwinCAT 3** Structured Text (`.TcPOU`, `.TcIO`, `.TcDUT`, `.TcGVL`) inside **Visual Studio 2022 (`17.x`, x64)**, **Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`)**, and **Visual Studio Code (`^1.85.0`, Windows x64)**.

- **100% Static Analysis**: No ADS connection or live PLC runtime required.
- **Zero Idle Overhead**: Starts only when you open the tool window; releases WebView2 on tab close and releases folder locks immediately on solution close.

![Interactive Walkthrough in TcXaeShell: Overview -> MAIN -> FB_Machine -> Child FBs -> Find Refs -> EXTENDS](assets/demo/demo-walkthrough.gif)

## What It Does

### 1. Visualize OOP & Call Architecture at a Glance
Open **Overview** or any POU, expand dependencies (`Expand`), and arrange cards cleanly with **Port-Aware Sugiyama Auto Layout** and orthogonal (`SmoothStep`) or `Bezier` routing:
- **Solid arrow** — calls, variable references, and GVL writes
- **Dashed hollow arrow** — `EXTENDS` inheritance
- **Dotted hollow arrow** — `IMPLEMENTS` interface realization

![OOP Architecture Overview & Auto Layout](assets/demo/01-overview-and-layout.png)

### 2. Group Repeated References (`Group Refs`)
Toggle **`Labels: Shown`** + **`Group Refs: On`** to bundle multiple references between any card pair into a single clickable **`(+N)`** pill with secondary gutter dots — click any item in the popover to jump straight to that line.

![Group Refs Popover](assets/demo/02-group-refs-popover.png)

### 3. Inspect Variables & Find References Project-Wide
Hover any identifier for its **type, scope, declaration line, and doc comment**; run **`Find Refs`** to list every usage across the solution in the bottom drawer and jump directly to each call site.

![Variable Inspector Tooltip and Find References](assets/demo/03-inspect-and-refs.png)

### 4. Built for Daily TwinCAT Editing
- **Live IDE Sync**: Detects unsaved TwinCAT tabs (`*`) across tabbed and split-view editing, discovers newly added/renamed/deleted POUs automatically, and updates open cards and **Overview** in place (plus a 1-click **`Refresh`** button next to **`Load Solution...`**) without resetting layout or scroll position.
- **Readable Cards**: Collapse all `VAR` blocks into a single summary pill, hide comments with one click, and view `[M]`/`[A]` Git status and collapsible `GVL R:`/`GVL W:`/`GVL R/W:` badges.
- **Save & Restore**: Save diagrams as Canvas JSON v2 (`Ctrl+S`); save dirty TwinCAT PLC files directly from the visualizer (`Ctrl+Shift+S`).

## Quick Install

> **Supported IDEs:** Visual Studio 2022 (`17.x`, `x64`), Beckhoff TcXaeShell 64Bit (Build 4026 / `17.x`), and Visual Studio Code (`^1.85.0`, Windows x64). Legacy 32-bit TcXaeShell (Build 4024) is not supported.

- **Visual Studio 2022**: Double-click `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix`.
- **Visual Studio Code (`win32-x64`)**: Open **Extensions** → **`...`** → **Install from VSIX...** and select `hosts\vscode-ext\dist\twincat-source-code-visualizer-win32-x64.vsix`, then click the **TwinCAT Visualizer** icon on the left **Activity Bar**.
- **Beckhoff TcXaeShell 64Bit**: Close all `TcXaeShell` windows and extract the VSIX in an elevated PowerShell prompt:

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

| Action | How |
| --- | --- |
| Open Visualizer (VS Code) | Click the **TwinCAT Visualizer** icon on the left **Activity Bar** |
| Open definition in new card | Double-click any identifier in code, or press `F12` |
| Jump to TwinCAT IDE editor | Card header menu → **Go to Definition (IDE)** |
| Expand & arrange | **Expand**, **Link Open**, **Auto Layout**, **Fit All** |
| Multi-select cards | `Ctrl+Click` or `Shift+Drag` marquee |
| Save diagram / Save PLC files | `Ctrl+S` (Canvas JSON v2) / `Ctrl+Shift+S` (TwinCAT files) |

## Build from Source

Requires Rust `>= 1.88`, Node.js `>= 22.6.0`, and Visual Studio 2022 (`17.x`) with the *Visual Studio extension development* workload and `.NET Framework 4.7.2` Developer Pack:

```powershell
.\scripts\build.ps1                # Visual Studio 2022 / TcXaeShell VSIX (default)
.\scripts\build.ps1 -Target VsCode # VS Code win32-x64 VSIX
.\scripts\build.ps1 -Target All    # Build and test both hosts
```

Outputs:
- Visual Studio 2022 / TcXaeShell: `hosts\vs2022-vsix\bin\Release\TwinCAT.CodeVisualizer.Vsix.vsix`
- Visual Studio Code: `hosts\vscode-ext\dist\twincat-source-code-visualizer-win32-x64.vsix`

## Architecture & License

- `core-rust/` — Standalone Rust static-analysis sidecar (`tc-visualizer-core.exe`) communicating via JSON-RPC 2.0 over `stdio`.
- `web-ui/` — Zero-runtime-dependency TypeScript + Vite canvas (Sugiyama layout, OVG/SVG routing, ST highlighter, Canvas JSON v2).
- `hosts/vs2022-vsix/` — Thin `.NET Framework 4.7.2` VSIX host embedding Edge WebView2.
- `hosts/vscode-ext/` — Thin zero-runtime-dependency TypeScript VS Code Extension host (`WebviewPanel`, `symbol/toPhysicalLine`, `workspaceState` persistence).

MIT License ([LICENSE](LICENSE)) · [ATTRIBUTION.md](ATTRIBUTION.md) · [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)
