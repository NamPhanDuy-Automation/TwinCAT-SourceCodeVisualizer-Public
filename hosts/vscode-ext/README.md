# TwinCAT Source Code Visualizer (VS Code)

Static interactive code-graph visualizer for **Beckhoff TwinCAT 3** (`.TcPOU`, `.TcDUT`, `.TcGVL`, `.TcIO`) and **PLC++** (`.plc`, `.st`, `.tpproj` when supported by the bundled core) inside **Visual Studio Code**.

- **100% Static Analysis**: No ADS connection or live PLC runtime required.
- **Zero Idle Overhead**: Starts only when you click the Activity Bar icon or invoke a command (`onView` / `onCommand` lazy activation). Releasing the tab (`×`) unloads the workspace and terminates `tc-visualizer-core.exe` immediately while keeping your Canvas JSON v2 snapshot in `workspaceState`.
- **Fast Tab Switching**: Keeps webview context alive while the visualizer tab is open.
- **Exact Physical Navigation**: *Go to Definition (IDE)* resolves `symbol/toPhysicalLine` and opens `.TcPOU` XML `<![CDATA[` blocks or plain-text `.plc`/`.st` files at the exact line.
- **Live Sync & Dirty Indicator (`*`)**: Tracks unsaved TwinCAT files, syncs edits/creates/deletes/renames in place without resetting layout, and limits `Ctrl+Shift+S` strictly to dirty TwinCAT source files.

## Commands

| Command | Where |
| --- | --- |
| **TwinCAT Visualizer: Open Visualizer** | Activity Bar icon, Command Palette, Explorer context menu (`.sln`, `.tsproj`, `.plcproj`, `.tpproj`, folder) |
| **TwinCAT Visualizer: Visualize Active TwinCAT POU** | Command Palette, Editor title bar, Editor & Explorer context menus on TwinCAT files |

## Keyboard Shortcuts (Inside Visualizer)

| Shortcut | Action |
| --- | --- |
| `Ctrl+S` | Save diagram as Canvas JSON v2 |
| `Ctrl+Shift+S` | Save dirty TwinCAT source documents only |
| `F12` / Double-click identifier | Open symbol definition in a new card |
| `Ctrl+Click` / `Shift+Drag` | Multi-select / marquee select cards |
| `Delete` | Close selected cards |

## License

MIT License — see `LICENSE` and `THIRD_PARTY_NOTICES.txt`.
