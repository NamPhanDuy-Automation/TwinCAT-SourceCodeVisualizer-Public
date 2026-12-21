# Changelog

All notable changes leading up to the `v1.0.0` public release are documented in this file.

---

## [1.0.0] - 2026-12-22

- **Pre-Publication Hardening, Build Pipeline & Legal Packaging**:
  - **VSIX Lifecycle & Race Hardening**: Added `_loadGeneration` + captured `session` validation across all `await` boundaries in `VisualizerToolWindowControl` (with generation-safe `_loadInFlight` cleanup in `finally`), force-disposed timed-out/faulted `workspace/unload` sidecar instances (`5s` cap) in `VisualizerSessionStore.OnAfterCloseSolution` (raising `SidecarExited`) so OS folder locks always release, deferred `_isWebViewReady = true` until `WebAssets`, `CoreWebView2.Settings`, virtual host mapping, all 5 handlers, and `core.Navigate(...)` complete, required `srcUri.IsDefaultPort` on `e.Source`, guarded `PostWebMessageAsJson` against `ObjectDisposedException` and `COMException`, and simplified `WebViewAirspaceGuard.IsDockAdornerTypeName` to `"DockAdorner"`.
  - **Web UI State & Input Bounds**: Normalized bare `\r` alongside `\r\n` (`/\r\n?/g`) in `iecst.ts` and `CodeCard.ts`, wrapped `VariableTooltip` `inspect` calls in `try/catch`, capped `sanitizeCanvasV2` (`MAX_CARD_WIDTH/HEIGHT = 4000`, `MAX_CANVAS_NODES = 1000`, `MAX_CANVAS_EDGES = 5000`) and browser `loadCanvas` (`32 MB`), deduplicated `normalizeEdgeKind`, passed `groupRefsEnabled` in `scheduleHostStateSnapshot`, guarded `restoreCanvasPayload` across `await`s via `layoutGeneration`/`activeRestoreGen` and `handleObjectsUpdated` via `syncGeneration`, and dropped unused `allPoints` in `ovgRouter.ts`.
  - **Build Automation, Metadata & Third-Party Notices**: Added PowerShell 5.1/7+ `scripts/build.ps1` (`vswhere.exe` MSBuild discovery, `-SkipTests`, `-Configuration`), `<Target Name="VerifyBundledAssets">` in `TwinCAT.CodeVisualizer.Vsix.csproj`, removed unused `System.Design` reference, added `THIRD_PARTY_NOTICES.txt` (bundled in VSIX alongside `LICENSE`), unified publisher/copyright to `NamPhanDuy-Automation`, and set `license = "MIT"` / `rust-version = "1.88"` in `core-rust/Cargo.toml` and `engines.node = ">=22.6.0"` in `web-ui/package.json`.
- **Gate #6 Follow-up Fixes & Optional Bundled Edge `(+N)` Popover**:
  - **Fixed `Visualize Active POU` in Folders Containing `#`**: Replaced blind `split('#')` in `core-rust/src/rpc.rs` (`handle_get_outline`) with `split_raw_path_or_uri_fragment`, preserving `#` inside directory names (e.g. `E:\Test\C#_Plc\MAIN.TcPOU`) while still stripping member fragments.
  - **Fixed Stuck Unsaved `*` After "Don't Save" (`P1-11`)**: Updated `RdtDocumentTracker.cs` to rescan the RDT whenever `dwEditLocksRemaining == 0` (even if a read lock lingers) or `RDTA_DocDataReloaded` fires, and added a coalesced `DispatcherPriority.Background` post-check after `OnAfterLastDocumentUnlock` to catch delayed TwinCAT DocData teardown.
  - **Fixed Overview (`PROJ`) & Member Headings Leaking Multi-Line Block Comments**: Rewrote `get_heading_display_text` in `core-rust/src/semantic/workspace.rs` using `st::lexer::tokenize` (skipping all `Comment`/`Pragma` tokens, stripping inline comments via UTF-16 columns) so leading `(* ... *)` comments never appear in Overview rows.
  - **Multi-Occurrence Edge Metadata & Explicit Anchor Locking**: Added `is_call` in `parser.rs`, `EdgeOccurrenceDto` (`label`, `anchorLine`, `role: "decl" | "call" | "access" | "inherit"`) on `OpenWindowLinkDto` and `AutoExpandEdgeDto`, explicit clicked-identifier locking (`explicitAnchor`) in `navigateIdentifier` / `upsertEdge` / `openReferenceMatch`, and label-then-nearest-line re-matching on `workspace/objectsUpdated`.
  - **Optional `Group Refs: Off / On` Toggle & Flat Popover (`web-ui`)**: Added Toolbar toggle `Group Refs: Off` (default) ↔ `Group Refs: On` (persisted as `groupRefs` in Canvas JSON v2 without storing `occurrences`), clickable `(+N)` muted `tabular-nums` pill suffix on focused non-inheritance edges, flat `5px` `.tc-line-ref-dot` markers on inactive occurrence lines, and `EdgeRefsPopover` (`#252526`, `1px solid #3E3E42`, `2px` radius, zero shadow/glow) closing on row select, outside click, `Esc`, pan/zoom, card close, or toggle off.

### Security
- **PLC File Safety (`P1-01`, `P1-02`, `P1-04`)**:
  - Restricted `VsTwinCatBridge.SaveAllDirtyDocumentsAsync` strictly to dirty RDT cookies matching `IsSupportedTwinCatFile` (no `VSCOOKIE_NIL` or `File.SaveAll`); `Ctrl+S` exports Canvas JSON v2 (`saveCanvas()`), while `Ctrl+Shift+S` calls `host/saveAllDocuments` (displaying `"Saved N TwinCAT PLC document(s)."` when `N > 0`).
  - Hardened `OpenSourceLocationAsync` to reject non-TwinCAT files, open root POUs/DUTs/GVLs/ITFs and members through open frames / `IVsHierarchy` / `EnvDTE.ProjectItems`, refuse opening raw XML for files inside a loaded solution project, and target `window?.Document?.Selection` for loose-file fallbacks.
  - Added `RestoreDirectory = true` on all 3 file dialogs, enforced `.json`-only saves in `HandleSaveCanvas` (UTF-8 no BOM, `try/catch`), and capped `HandleLoadCanvas` at `32 MB` with `FileShare.ReadWrite | FileShare.Delete` and `ParseJsonSafe`.
- **WebView2 Lockdown, CSP & Safe Parsing (`P1-06`, `P1-07`)**:
  - Locked `CoreWebView2.Settings` (`AreDevToolsEnabled = false` in Release, default context menus/accelerators/autofill/password/zoom/status/error page disabled), changed virtual host mapping to `CoreWebView2HostResourceAccessKind.Deny`, blocked external navigation/new windows/permissions, validated `e.Source` origin against `https://twincat-visualizer.local`, added explicit `AllowedSidecarMethods` allowlist + `"host_"` ID rejection, introduced `CoreSidecarClient.ParseJsonSafe` (`DateParseHandling.None`, `MaxDepth = 64`), added strict CSP in `web-ui/index.html` (`connect-src 'none'` in `dist`; dev HMR relaxed only in Vite dev server), replaced `.innerHTML` usage in `VariableTooltip.ts` and `CodeCard.ts` resize SVG, escaped `'` in `iecst.ts`, and checked reparse points before writing opt-in airspace logs.
  - Bounded `core-rust/src/main.rs` `stdin` reads via `read_bounded_line` (`reader.by_ref().take(MAX_LINE_BYTES + 1)`, `MAX_LINE_BYTES = 16 MB`), discarding oversized tails, returning `-32600` (and `-32700` for invalid UTF-8), and recovering poisoned stdout mutexes.

### Changed
- **Pure TS Port-Aware Sugiyama Auto Layout (`P2-06`)**:
  - Replaced `elkjs` with a synchronous pure TypeScript Port-Aware Sugiyama layout engine (`web-ui/src/canvas/autoLayout.ts`, zero external runtime dependencies, `< 5ms` for 50 nodes, verified by 7 `node --test` unit tests in `web-ui/tests/autoLayout.test.ts`).
- **3 Distinct SVG Edge Styles & Unified Label Placement (`edgesSvg.ts`, `ovgRouter.ts`, `P2-01`)**:
  - Styled `call`/`outgoing`/`incoming`/`gvlWrite` as solid stroke + filled triangle arrowhead, `extends` as dashed `6 4` + hollow triangle (`fill: #1E1E1E`), and `implements` as dotted `2 3` + hollow triangle (`fill: #1E1E1E`).
  - Unified label placement onto `computePolylineLabelPosition` / `computeBezierLabelPosition`, exported shared `clamp` from `edgeRouter.ts`, and consolidated Bezier construction into `buildHorizontalBezier`.
- **`SourceAdapter` Seam, Unified ST Resolver & Perf (`P2-03`)**:
  - Updated `watcher.rs` to filter files via `SourceAdapter::supported_extensions()`, unified `resolve_chain` / `resolve_reference_target` / `inspect_variable` / GVL lookup onto `ResolvedChainStep`, merged dependency resolvers into `resolve_dependencies`, cached `implementation_chains` on `PlcSymbolIr` during parallel `rayon` parsing, and built candidate outlines once per match in `find_references`.
- **Host Constants & Single-Pass Stdout Routing (`P2-04`)**:
  - Centralized shared TwinCAT extensions, ToolWindow identity, env-flag helpers, and extension-dir resolution in `Services/TwinCatConstants.cs`; skipped stdout JSON parsing in `CoreSidecarClient.ReadStdoutLoopAsync` when no matching `"host_"` call is pending.
- **UI Spec Alignment & Mock Parity (`P2-05`)**:
  - Wired `--tc-edge-rest`, `--tc-minimap-node-fill`, `--tc-minimap-node-stroke`, and `--tc-accent-tint-subtle` via `getComputedStyle`, renamed `VariableTooltip` `"Jump to Decl"` → `"Open Definition"`, updated `findOpenPosition` (`96×40` gaps, actual `360×420` / `470×340` sizes), kept `.tc-toolbar` `row-gap: 4px` on wrap (`<= 1099px`), enabled `tabular-nums` on `.tc-picker-item-kind` and `.tc-var-collapsed-pill`, updated `vite.config.ts` to `assetInfo.names`, and synced `mockFixture.ts`.
  - Resolved all `cargo clippy --all-targets -- -D warnings` diagnostics across `core-rust`.

### Fixed
- **Workspace Unload & Sidecar Recovery (`P1-03`, `P1-07`)**:
  - Added `"workspace/unload"` RPC (dropping `WorkspaceWatcher` before resetting `Workspace`), dropped old watcher before locking `workspace` in `handle_workspace_load`, matched `root_dir` via separator-guarded `normalize_path_key` (ignoring foreign files instead of `unwrap_or(0)`), and updated `VisualizerSessionStore.OnAfterCloseSolution` to dispose `_sidecar` immediately when the tab is closed or send `workspace/unload` + emit `host/workspaceCleared` when open.
  - Hardened `CoreSidecarClient` (`volatile bool _disposed`, `bool` return from `SendRawJsonAsync`, `30s`/`120s` timeouts, 2 KB stderr tail, pending-call faulting + `Exited` event), added `EnsureSidecarAndWorkspaceAsync` auto-restart/reload, and added `try/catch` + `30s` timeout in `hostBridge.ts`.
- **Git Locking Safety & Coalesced Batch Sync (`P1-05`)**:
  - Updated `git.rs` to pass `GIT_OPTIONAL_LOCKS=0` and `--no-optional-locks status --porcelain -z -u` (safe NUL-delimited UTF-8/Vietnamese paths, `R`/`C` source skips, `3s` timeout killing hung processes).
  - Added `reload_file_no_refresh` / `remove_file_no_refresh` so batches refresh index and git once, diffed full `all_uris()` on `.plcproj` reloads, capped sliding debounce at `MAX_DEBOUNCE_WAIT = 1000ms`, and logged `watcher.watch` errors to `stderr`.
- **Paths, Traversal & `.xti` Resolution (`P1-09`)**:
  - Fixed case-insensitive `\\?\UNC\` and `file:` handling, `file:////` before `file:///`, Windows `\\server\share\...` UNC output, `#` preservation in raw Windows paths (`StripUriOrMonikerFragment`), and 8.3 short-path expansion via `GetLongPathNameW`.
  - Switched `tc3_xml.rs` traversal to `entry.file_type()` (skipping symlinks/junctions), enforced `depth <= 32`, ignored build/VCS dirs, resolved `.sln` → `.tsproj` → `_Config\PLC\*.xti` (`PrjFilePath`) → `.plcproj` before directory fallback, avoided nested `.plcproj` dirs, and protected explicit `<Compile Include>` entries via `is_explicit_compile`.
- **Header Block Comments, ST Lexer/Parser, GVL & `LineMap` (`P1-08`, `P1-10`)**:
  - Token-based header/POU/DUT classification (preserving `EXTENDS`, `IMPLEMENTS`, pragmas, and `Alias`/`Enum`/`Struct` after leading `(* ... *)` comments).
  - Normalized bare `\r` alongside `\r\n`, fixed empty `VAR END_VAR`, added multi-interface `extends_types`, guarded `$` EOL escapes, synced `__TRY`/`__CATCH`/`__FINALLY`/`__ENDTRY`/`THIS`/`SUPER` keywords with `iecst.ts`, allowed `Keyword` after `.`, added `OutputAssign` (`=>`) token and formal-param call skip, checked local/inherited variables before `unqualified_globals`, kept `gvlWrite` edges to owning GVLs for unqualified struct writes, switched `index_enum_values` to `paren_depth`, and fixed `LineMap` for `<![CDATA[` leading whitespace, empty `PropertyGet`/`PropertySet` declarations, and synthetic `Property` `GET`/`SET` lines.
- **RDT Dirty Tracking, Web UI State & Airspace Lifecycle (`P1-11`, `P1-12`)**:
  - Rescanned RDT on last unlock, clean save/attribute change, or `RDTA_MkDocument` (`volatile bool _disposed`, cleared events on `Dispose()`).
  - Added `sanitizeCanvasV2`, lowercase base-URI Git status matching, `Ctrl/Meta/Shift` guards on collapsed `VAR`/member rows, live `updateOutlineInPlace` / `handleObjectsUpdated` syncing (including `VAR` button, `<>` handler, edge kinds, Object Picker), drag cancellation on `buttons === 0` / `blur` + `CodeCard.dispose()` + `EdgesSvgLayer.cancelInteractions()`, scroll-settle snapshot + `autoCoord` preservation, full collapsed `VAR` virtual-line mapping + auto-expand flash, `VariableTooltip` hiding + `isConnected` guard, `layoutGeneration` guard, extra→primary edge upgrade, title-based `openObjectByName`, trimmed `PROJ` menu, length-proportional Bezier hit sampling, host `_loadInFlight` coalescing + cached `LastSummary` + `2s` restore defer, `UpdateFileIndexFromObjectsUpdated` empty-key pruning + `_initCts.Dispose()`, and `WebViewAirspaceGuard` unload/menu-loop/capture-stream cleanup.

### Removed
- **`elkjs` & `sha2` Dependencies (`P2-06`, `P2-02`)**: Uninstalled `elkjs` (removing `elk.bundled.js` from `web-ui/dist/` and VSIX, returning `web-ui/dist/` to **0 external runtime dependencies**) and removed `sha2 = "0.10"` + `compute_sha256` from `core-rust`.
- **Legacy Router, DTOs & Dead Code (`P2-01`, `P2-02`, `P2-04`, `P2-05`)**:
  - Removed ~662 lines of unused pre-OVG routing code from `web-ui/src/canvas/edgeRouter.ts`.
  - Removed unused `v0.1.3` Rust/TS DTOs and fields (`OutlineTextPartDto`, `RpcDispatcher::workspace`, `PlcObjectKind::Unknown`, `to_vscode_symbol_kind`, `SourceReferenceDto`, `SavedSymbolRefDto`, `SymbolPathEntryDto`, `CommentRangeDto`/`commentRanges`/`TextSpanRange`/`filter_comments`, `implementation_language`, `document_hash`, `GvlAccessRecord.line`, `implementation_physical_start_line`, `total_range`, `declaration_only`, `definition_position`, `OutlineFileDto.display_text_range`, `OutlineAttributeDto.{class_type, language, display_text}`). Retained `"symbol/toPhysicalLine"` for `hosts/vscode-ext/` with integration test coverage.
  - Removed unused VSIX `<Reference>` entries (`System.Design`, `System.Windows.Forms`, `System.Xml`, `System.Xml.Linq`; kept `System.Drawing`), unused `xmlns:wv2`, dead C# members (`TryGetActiveDocumentPathAsync`, `IsSnapshotMode`, public `EvaluateAirspaceState()`), and orphan CSS/TS/SVG remnants (`.is-comments-hidden`, `.is-comment-line`, `HighlightedLine.isCommentOnly`, `dataset.tcGit`, non-git `dataset.badgeKind`, `tc-arrow-rest-fg`, `tc-arrow-hollow-rest-fg`, `tc-edge-group`, `CanvasControls.setSelectedUri`, `EdgesSvgLayer.setFocusedUri`, `FilesChangedNotificationDto`, `workspace/filesChanged`).

### Docs
- **Public Release Documentation & Attribution**:
  - Updated `ATTRIBUTION.md`, `THIRD_PARTY_NOTICES.txt`, and `README.md` (`v1.0.0`, removed `sha2`, updated `notify` to `CC0-1.0` with `180 ms` sliding / `1000 ms` max cap, confirmed zero external runtime dependencies in `web-ui/dist/`, and documented PowerShell 5.1/7+ `TcXaeShell` installation and `scripts/build.ps1`).

## [1.0.0-rc.2] - 2026-12-19

### On-Save Sync + Unsaved (`*`) Indicator
- **Visual Studio RDT Tracker (`hosts/vs2022-vsix/Services/RdtDocumentTracker.cs`, `VisualizerToolWindowControl.xaml.cs`)**:
  - Subscribed to `IVsRunningDocTableEvents3` (`AdviseRunningDocTableEvents` / `UnadviseRunningDocTableEvents` on dispose) to track dirty state via `IVsPersistDocData.IsDocDataDirty` (correctly clearing `*` on `Ctrl+Z` back to clean or document close) and scan open documents once when WebView2 becomes ready.
  - Dispatches `workspace/syncFiles` on a background thread (`Task.Run`) on `OnAfterSave` with zero UI-thread blocking and zero per-keystroke XML parsing or Automation Interface calls.
  - Tracks normalized file path → `objectId` mappings so dirty state maps to both root POUs and nested members (methods/properties/actions/transitions).
- **Coalesced Save Sync Queue (`core-rust/src/watcher.rs`, `rpc.rs`, `models.rs`, `main.rs`, `workspace.rs`)**:
  - Unified `notify` file-system events and host `workspace/syncFiles` into a single `180ms` sliding debounce queue so one `Ctrl+S` triggers exactly one incremental re-parse.
  - Renamed notification to `workspace/objectsUpdated` with `changedFiles`, `failedFiles`, `removedUris` (including deleted/renamed nested members), full member outlines, and concise `summary` text (`Synced: <POU>` or non-destructive XML skip message).
- **Flat Unsaved `*` Indicator & Surgical In-Place Update (`web-ui/src/components/CodeCard.ts`, `main.ts`, `styles.css`, `types.ts`, `mockFixture.ts`)**:
  - Added flat `*` immediately after `.tc-card-title` (`12px`, weight `500`, `#9D9D9D` resting / `#D4D4D4` when `.is-selected`, `title="Unsaved changes in editor (press Ctrl+Shift+S to sync)"`) with zero colored badges, blinking, or border changes.
  - Added `CodeCard.updateOutlineInPlace` preserving card `(x, y)`, `width`/`height`, `scrollTop`/`scrollLeft`, `VAR` collapse, comment toggle, and viewport pan/zoom while refreshing outgoing edge `anchorLine` values and re-running the OVG routing pipeline + minimap (never calling `Auto Layout` or `fitAll()`).
  - Exposed `window.__tcVisualizerTest` helpers in browser preview mode for testing `dirtyStateChanged`, `objectsUpdated`, and line-insertion anchor shifts.
- **Active Member Resolution in `Visualize Active TwinCAT POU` (`VsTwinCatBridge.cs`, `VisualizerPackage.cs`, `RdtDocumentTracker.cs`, `workspace.rs`, `rpc.rs`)**:
  - `VsTwinCatBridge` now implements `IVsSelectionEvents` (`SVsShellMonitorSelection` / `SEID_DocumentFrame`), captures the active TwinCAT target via `TryCaptureCurrentIdeTarget` *before* `frame.Show()` in `ExecuteVisualizeActivePou`, walks `IVsHierarchy` upward via `VSHPROPID_Parent` (shared with `RdtDocumentTracker`) to resolve owning physical files and qualified member chains, ignores Visualizer's own frame/caption, and strips known TwinCAT/VS bracket tags (`[METH]`, `[Read Only]`, etc.) instead of discarding the member name.
  - `symbol/getOutline` now accepts ordered `memberHints` arrays (plus `memberHint`), tries each hint inside the owning file and across qualified workspace names, and falls back to the parent POU.
- **`DocumentLikeTool = true` Lifecycle & Package-Scoped Session Store (`VisualizerPackage.cs`, `VisualizerSessionStore.cs`, `VisualizerToolWindow.cs`, `VisualizerToolWindowControl.xaml/.cs`, `TwinCAT.CodeVisualizer.Vsix.csproj`)**:
  - Switched `[ProvideToolWindow]` to `[ProvideToolWindow(typeof(VisualizerToolWindow), DocumentLikeTool = true)]` (pinned `VisualizerWindowInstanceId = 0`, zero `[ProvideToolWindowVisibility]` / `[ProvideAutoLoad]`) so VS/TcXaeShell starts with `0` `msedgewebview2.exe` and `0` `tc-visualizer-core.exe` processes, keeps the Visualizer tab open during Debug/Online transitions, and natively destroys `ToolWindowPane` + `WebView2` on `×` close (removing `IVsWindowFrameNotify`/`IVsWindowFrameNotify3` recreate machinery).
  - Moved `CoreSidecarClient`, `LastCanvasSnapshotJson` + `LastSnapshotWorkspacePath`, and lazy `IVsSolutionEvents` (clearing snapshots on solution close/change) into package-owned `VisualizerSessionStore`, disposing `tc-visualizer-core.exe` in `VisualizerPackage.Dispose()`.
  - Simplified `VisualizerToolWindowControl` to single-shot lazy `WebView2` creation with `CancellationTokenSource` + `_disposed` checks after every `await` (preserving `250ms`/`600ms` close-race retries, `--renderer-process-limit=1`, GPU ON by default, `MemoryUsageTargetLevel.Low` on tab switch, and full handler/timer/`PreviewSnapshot.Source = null` cleanup in `Dispose()`).
- **Transient Tool Window & Edge Metadata Parity (`VisualizerPackage.cs`, `workspace.rs`, `tc3_xml.rs`, `main.ts`, `mockFixture.ts`)**:
  - Added `Transient = true` on `[ProvideToolWindow(typeof(VisualizerToolWindow), Style = VsDockStyle.MDI, Transient = true)]` (confirming zero `[ProvideToolWindowVisibility]` / `[ProvideAutoLoad]`) so VS/TcXaeShell does not reopen Visualizer automatically on launch and neither `tc-visualizer-core.exe` nor `WebView2` starts before the user opens the Tool Window.
  - Fixed real-workspace dashed edge styles (`extends`, `implements`, `gvlWrite`) and instance/variable edge labels: `navigateIdentifier` now resolves pair link metadata instead of hardcoding `edgeKind: "call"` / `label: target.displayText`, `openMemberUri` and `linkOpenWindows` now upgrade existing primary edges when richer metadata arrives, `compute_links_between_open_windows` updates `label` and `anchor_range` when upgrading to `gvlWrite`, `resolve_anchored_dependencies` resolves longest chain prefixes first (e.g. `GVL_IO.bRunLight` instead of bare `GVL_IO`), nested struct GVL writes (e.g. `GVL_IO.stCfg.fTargetPos := ...`) emit dashed `gvlWrite` edges to the root GVL, and `find_header_end_line` keeps multi-line `EXTENDS`/`IMPLEMENTS` headers when a POU has no `VAR` block.
- **Lazy-Init & Auto-Dispose `WebView2`, Zero Pan/Zoom SVG Rebuild & Comment DOM Skipping (`VisualizerToolWindow.cs`, `VisualizerToolWindowControl.xaml/.cs`, `edgesSvg.ts`, `iecst.ts`, `CodeCard.ts`, `autoLayout.ts`, `main.ts`, `styles.css`)**:
  - Replaced static XAML `<wv2:WebView2>` with dynamic lazy instantiation inside `EnsureWebViewAlive()` and full disposal on Tool Window close (`IVsWindowFrameNotify` + `IVsWindowFrameNotify3`: `OnClose` / `FRAMESHOW_WinClosed` / `FRAMESHOW_DestroyMultInst` via `IVsWindowFrame2.Advise`), freeing all `msedgewebview2.exe` processes (`0 MB` when closed) and clearing `PreviewSnapshot.Source = null`, while keeping `tc-visualizer-core.exe` (`~1.2 MB` Private) alive and keeping `MemoryUsageTargetLevel.Low` when merely switching tabs. Guarded async creation/teardown with `_webViewGeneration` + `250ms`/`600ms` retries for rapid close/reopen, added `--renderer-process-limit=1` (GPU stays ON by default; no `TrySuspendAsync`), capped `_pendingMessages` at `64`, and added debounced `host/stateSnapshot` / `host/beginRestore` / `host/restoreComplete` Canvas JSON v2 restoration scoped to the active solution.
  - Stopped `EdgesSvgLayer.renderNow()` from clearing/rebuilding SVG DOM and re-running OVG/A\* on pure pan/zoom frames (`bgSvg`/`fgSvg` inherit `.tc-world`'s GPU `translate3d` transform); added `setZoom(zoom)` toggling `.tc-labels-suppressed` below `50%` (synced on init and restore) and triggered `syncViewportAndEdges()` strictly when crossing the `45%` compact LOD threshold.
  - Added `skipComments` support to `renderHighlightedLines` (preserving `blockCommentDepth`, skipping pure comment rows and inline comment spans, treating empty lines inside `(* ... *)` as comment-only, trimming leading/trailing blanks per declaration/implementation part, and collapsing blank runs separated only by hidden comments to at most 1 line while `Comments: Hidden`); updated `CodeCard.ts` to compute `partEndLine` from `rawLines.length`, skip empty comment-only `.tc-code-body` blocks, and re-render cleanly (preserving scroll) on comment toggles.
  - Released the lazy-loaded `ELK` instance reference after `30s` idle in `autoLayout.ts`.
- **RAM & CPU Optimization (`autoLayout.ts`, `TwinCAT.CodeVisualizer.Vsix.csproj`, `VisualizerToolWindowControl.xaml.cs`, `WebViewAirspaceGuard.cs`)**:
  - Lazy-loaded `elkjs/lib/elk.bundled.js` via dynamic `import(...)` on first `Auto Layout` click (cutting startup `dist/assets/app.js` from `1,620.51 kB` down to `139.18 kB` initially, `141.60 kB` after the SVG/comment/snapshot optimizations; bundled separately as `WebAssets/assets/elk.bundled.js`).
  - Added `CoreWebView2EnvironmentOptions` disabling unnecessary Chromium background services (`--disable-extensions`, `--disable-background-networking`, `--disable-sync`, `--disable-component-update`, `--disable-features=TranslateUI,MediaRouter,OptimizationHints`) plus opt-in `TC_VISUALIZER_DISABLE_GPU=1` (`--disable-gpu --disable-gpu-compositing`), while keeping GPU compositing enabled by default.
  - Wired `CoreWebView2.MemoryUsageTargetLevel` to `Low` when `!IsVisible` or `MainWindow.Deactivated` and `Normal` when visible and active (without hiding or snapshotting WebView2 or losing canvas state).
  - Reused scratch traversal collections (`Stack`/`Queue`/`HashSet`, cleared in `finally`) inside `WebViewAirspaceGuard.cs`, raised Live Mode `LayoutUpdated` throttle from `50ms` → `150ms` (keeping immediate `SEID_WindowFrame` / `WM_ENTERMENULOOP` handling), and defaulted `%TEMP%\tc_visualizer_airspace.log` to **OFF** (opt-in via `TC_VISUALIZER_AIRSPACE_LOG=1`).
- **Object Picker Member Search (`core-rust/src/semantic/models.rs`, `workspace.rs`, `web-ui/src/components/Toolbar.ts`, `types.ts`, `mockFixture.ts`, `styles.css`)**:
  - `Workspace::load_summary().objects` now includes nested members (`Method`, `Property`, `Get`, `Set`, `Action`, `Transition`) with optional `parentQualifiedName` (while keeping `rootCount` strictly counting roots), also allowing `VisualizerToolWindowControl.UpdateFileIndexFromSummary` to track dirty `*` state on open member cards immediately after load.
  - `Toolbar.ts` shows root objects (with member counts) when unfiltered and searches/ranks all roots + members (exact `qualifiedName` > prefix > name prefix > substring, capped at `120` rows with a narrowing hint) when typing so queries like `FB_Machine.General_Enable` never report `No matches`.
- **Member-Aware `Show in IDE Editor` (`VsTwinCatBridge.cs`, `VisualizerToolWindowControl.xaml.cs`, `CodeCard.ts`, `main.ts`)**:
  - Preserves `#fragment` (plus optional `qualifiedName` and `kind`) in `host/openRawSource` instead of stripping to the parent `.TcPOU`/`.TcIO`.
  - Resolves and opens the exact Method/Property/Get/Set/Action/Transition editor via: (1) already-open matching `IVsWindowFrame`, (2) `IVsHierarchy` walk (RDT parent first, then `IVsSolution` + `GetNestedHierarchy`) using `IVsProject.OpenItem`, `VSHPROPID_ExtObject` (`ProjectItem.Open`), or `IVsUIHierarchy.ExecCommand` (`UIHWCMDID_DoubleClick` / `UIHWCMDID_EnterKey`), (3) recursive `EnvDTE.ProjectItems`, and (4) parent file fallback with explicit Status Bar notice. Also fixed signed `Int32` `VSITEMID_NIL` (`-1`) conversion via `TryToItemId`.
- **Single-Block Merged `VAR` Collapse (`web-ui/src/components/CodeCard.ts`, `styles.css`)**:
  - Keeps per-section `varRanges` in `core-rust` while merging all `VAR* ... END_VAR` blocks in a card's declaration part into **1** single `.tc-var-collapsed-pill` (unique `VAR*` kinds, summed line count, full per-block tooltip breakdown, interstitial blank/comment/pragma lines hidden, and every collapsed virtual line mapped to the pill for stable edge anchoring).
- **Auto-Hide Flyout Airspace Fix (`hosts/vs2022-vsix/Services/WebViewAirspaceGuard.cs`)**:
  - Fixed unpinned tool windows (`Solution Explorer`, `Git Changes`, etc.) rendering behind WebView2 by walking upward from `_hostGrid` to find `AutoHideRootControl` before BFS (`10000` node cap), no longer skipping `AutoHideChannelControl` (only `AutoHideTabItem`), increasing DFS cap (`500` → `4000`), recognizing `AutoHideFlyout`/`AutoHideFrame`/`AutoHideWell` (both in `AutoHideRootControl` and separate `HwndSource`s), tracking active `VSFRAMEMODE2.VSFM_AutoHide` `IVsWindowFrame`s via `VSFPROPID_DocView`/`IVsUIWpfElement` screen-rect overlap (zero impact on pinned `VSFM_Dock` windows), extending delayed checks to `60ms`/`160ms`/`320ms`, and logging one-time miss diagnostics.
- **Toolbar & View Controls Polish (`web-ui/src/components/Toolbar.ts`, `styles.css`)**:
  - Aligned `Labels: Hidden` active border/tint (`.is-active`, `aria-pressed="true"` when hidden) with `Comments: Hidden`.
  - Thickened `.tc-canvas-controls` border to `2px solid #5A5A5E` with `#3E3E42` internal separators and `#5A5A5E` button hover borders.
- **Edge Labels Toggle (`web-ui/src/canvas/edgesSvg.ts`, `Toolbar.ts`, `main.ts`)**:
  - Added `Labels: Hidden` / `Labels: Shown` toggle in the Canvas View toolbar group (default **OFF** / `Hidden`) to control focused edge label pills.
- **Save-All Shortcut Forwarding from WebView2 (`web-ui/src/main.ts`, `VisualizerToolWindowControl.xaml.cs`, `VsTwinCatBridge.cs`)**:
  - Added a capturing `keydown` handler in WebView2 for `Ctrl+Shift+S` and `Ctrl+S` forwarding `host/saveAllDocuments` to Visual Studio (`IVsRunningDocumentTable.SaveDocuments` with `File.SaveAll` fallback), preventing Chromium from swallowing the shortcut and triggering automatic On-Save sync.
- **Immediate Edge Anchoring for Opened Members & Parents (`web-ui/src/main.ts`, `CodeCard.ts`, `ovgRouter.ts`, `edgeRouter.ts`, `autoLayout.ts`)**:
  - Opening a member (Action, Method, Property, Get/Set, Transition, or clickable badge) or parent POU now immediately resolves `anchorLine` / `edgeKind` / `label` via `graph/linkOpenWindows` (without needing to click `Link Open`), and falls back to the `.tc-member-row` vertical center via `CodeCard.getMemberAnchorY` when the member is not called directly in the parent's ST body.
- **Stable Pan-Only Minimap Interaction (`web-ui/src/canvas/viewport.ts`, `styles.css`, `main.ts`)**:
  - Computed resting Minimap `worldBounds` as `union(cardsBounds + 120px, viewportRect) + 80px` safety margin (minimum `1.25×` viewport span) so a single card at `100%` zoom never overflows or clips the blue viewport border, and froze the projection snapshot during pointer drag so card scale never fluctuates or self-zooms.
  - Strictly locked `camera.zoom` during Minimap interaction (and ignored wheel events on `.tc-minimap`), clamped the rendered `#007ACC` viewport rect inside canvas borders, differentiated inside-rect 1:1 grab (`grabOffsetWorld`, `grab`/`grabbing` cursor) from outside-rect center jump, added `setPointerCapture` / `releasePointerCapture`, and batched pan updates via `requestAnimationFrame` without re-running OVG/A\* routing mid-drag.
- **Overlap-Only WebView2 Airspace Guard (`hosts/vs2022-vsix/Services/WebViewAirspaceGuard.cs`, `VisualizerToolWindowControl.xaml/.cs`)**:
  - Eliminated stutter and frame-jumping when hovering collapsed Auto-Hide tabs (`TcAgent Chat`, `Solution Explorer`, `Git Changes`) or clicking docked non-overlapping tool windows (`Error List`): removed `IsCursorOverAutoHideTabStrip` (`GetCursorPos` + `VisualTreeHelper.HitTest`), `_pollTimer` (`120ms` full-tree polling), `MainWindow.Deactivated`, blind `SEID_WindowFrame` freezes, and `LocationChanged`/`SizeChanged` snapshot holds.
  - Replaced with physical-screen overlap checks (`PointToScreen` on both sides, `> 4px` overlap in both width and height) against `WebViewHostGrid`: triggers Snapshot Mode strictly on `WM_ENTERMENULOOP`, non-`ToolTip` `PopupRoot` or active dock drag adorners (`DockAdornerWindow`/`DockGroupAdorner`/`DockSiteAdorner`/`DockAdorner`), and expanded Auto-Hide flyouts (`AutoHideWindow`/`AutoHideSlide`/`AutoHideHwndContentControl` inside BFS-cached `WeakReference` `AutoHideRootControl`, requiring `IsVisible && ActualWidth > 80 && ActualHeight > 80 && overlap > 4px`).
  - Driven by `SEID_WindowFrame` (immediate + single-shot `60ms`/`160ms`/`320ms` checks for flyout animation) and trailing-edge coalesced `LayoutUpdated` (initially `50ms` Live / `16ms` Snapshot; later raised to `150ms` Live) instead of idle timers.
  - Wrapped `WebView` (`Panel.ZIndex="2"`) and `PreviewSnapshot` (`Panel.ZIndex="1"`, `Stretch="Fill"`, `BitmapScalingMode="HighQuality"`, `UseLayoutRounding="True"`, `SnapsToDevicePixels="True"`) in `WebViewHostGrid` (`ClipToBounds="True"`, `Margin="0"` on both, `Padding="0"` on `UserControl`), preserving `_airspaceGeneration`-guarded on-demand JPEG captures (`150ms` timeout) and `Visibility.Hidden` (never `Collapsed`).
  - Added compact transition-only diagnostics to `%TEMP%\tc_visualizer_airspace.log` (including DPI `bmp_mismatch` alerts, `256 KB` cap; later defaulted **OFF**, opt-in via `TC_VISUALIZER_AIRSPACE_LOG=1`).

### Layout, Edge Routing & IDE Alignment
- **Port-Aware Sugiyama Auto Layout (`web-ui/src/canvas/autoLayout.ts`, `CanvasControls.ts`)**:
  - Added the flat `Auto Layout` control beside `Fit All` powered by `elkjs/lib/elk.bundled.js` (zero Web Workers for WebView2 virtual host compatibility), using `FIXED_POS` code-line ports, mental-map pre-sorting (`NODES_AND_EDGES`), and clearing stale `manualOffset` values while letting the orthogonal router compute all edges.
- **Orthogonal Visibility Graph (OVG) + Direction-Aware A\* + Left-Edge Router (`web-ui/src/canvas/ovgRouter.ts`)**:
  - Implemented `margin = 16px` visibility grid, `20px` landing stubs, dynamic opposite/same-side port choice, Direction-Aware A\* (`MinHeap`, `bend * 80`, `crossings * 400`, `overlap * 2`, `+10000` interior fallback routed onto `bg`), Left-Edge parallel lane spreading (`11px`, bounded by card clearance & `20px` stubs), `4px` flat crossing gaps, safe `6px` corner arcs, Smart Label Placement, and 2-mode drag/resize geometry caching.
- **Port Spreading & Scroll-Stable Elastic Endpoint Sliding (`ovgRouter.ts`, `CodeCard.ts`, `edgesSvg.ts`, `main.ts`)**:
  - Added pure `spreadCardPorts` (`MIN_PORT_GAP = 6px`, `otherEndY` anti-X-crossing tie-breaker, clamped inside `[bodyTop + 8px, bodyBottom - 8px]`) shared between idle OVG and `.tc-card-body` scroll rendering.
  - Scrolling inside `.tc-card-body` now runs Elastic Endpoint Sliding (`rAF`-throttled, locking port sides, corridor lanes, and labels) followed by a single `150ms`-debounced full OVG pass.
- **1-Axis Orthogonal Segment Slide (`edgesSvg.ts`, `canvasV2.ts`)**:
  - Added `12px` transparent segment-only hit-strokes on `bgSvg` (`ew-resize` / `ns-resize`) to drag SmoothStep middle segments along one axis (`manualOffset` persisted in Canvas JSON v2; double-click resets).
- **IDE Tab Width & Multi-Select Link Polish**:
  - Added `tab-size: 4;` on `.tc-card-body`, `.tc-line-code`, and `.tc-ref-snippet` in `web-ui/src/styles.css` to match TwinCAT 3 IDE (`TcXaeShell`) alignment without altering UTF-16 `data-col` offsets.
  - Renamed `Clear Links` → `Clear Link` and scoped `2+` card selection highlighting, `Link Open`, and `Clear Link` strictly to edges between selected cards.

---

## [1.0.0-rc.1] - 2026-12-18

### Release Metadata
- **Version `1.0.0` & Publisher `NamPhanDuy-Automation`**: Updated VSIX identity (`Version="1.0.0"`, `Publisher="NamPhanDuy-Automation"` in `source.extension.vsixmanifest`), assembly metadata (`1.0.0.0`, `AssemblyCompany("NamPhanDuy-Automation")`), `core-rust/Cargo.toml`, and `web-ui/package.json`.

### Interaction & Ergonomics Improvements
- **Unified `Expand` Button**: Merged `Expand 1L` and `Expand 2L` into a single `Expand` button (fixed 1 dependency level) on both the Toolbar and card header context menu.
- **`Ctrl + Left-Click` Multi-Select & Occluded-Edge Foreground Override**:
  - Holding `Ctrl` + Left-Click anywhere on a card (excluding header buttons/clickable badges) toggles multi-selection (replacing `Ctrl+Click` code navigation inside `.tc-code-body`).
  - Strictly for `Ctrl+Click` selections, highlighted edges (all incident edges for 1 selected card, or strictly edges between selected cards for 2+ selected cards) promote to the foreground SVG layer (`fg`, `z-index: 100`) above covering cards until deselected.
- **Code Navigation & Header Menu**:
  - Retained **Double-click**, **`F12`**, and identifier right-click **`Open Definition (F12)`** inside `.tc-code-body`.
  - Renamed card header context menu `Show in IDE Editor` → **`Go to Definition (IDE)`**.
- **`Shift + Drag` Marquee Box-Selection & Group Operations**:
  - `Shift + Left-Drag` draws a flat VS Precision Blue selection box (`#007ACC` / `rgba(0, 122, 204, 0.14)`), selecting intersected cards (`Ctrl + Shift + Drag` adds to selection without activating the `Ctrl+Click` foreground-edge override).
  - Multi-selected groups (`Ctrl+Click` or `Shift+Drag`) scope **`Link Open`**, **`Clear Link`** (strictly among selected cards when 2+ selected), **`Close`** (`×` / `Close Selected (N)` / `Delete` key), and **Group Header Drag** across the selected cards.
- **Resizable `References` Drawer**: Added a top `4px` `ns-resize` handle (`100px` min to `70vh` max) with session-only in-memory height persistence.

---

## [0.2.0] - 2026-12-17

### Architecture & Licensing Overhaul
- **MIT License Re-architecture**: Replaced the inherited LGPL-3.0 `web_visualizer/` frontend and `jsstitcher/` bundler with an original MIT-licensed codebase across all three layers (`core-rust/`, `web-ui/`, `hosts/vs2022-vsix/`).
- **Standalone Rust Static-Analysis Core (`core-rust/` → `tc-visualizer-core.exe`)**:
  - Replaced `TwinCAT.CodeVisualizer.Core` (C#) with a parallel Rust backend (`roxmltree` + `rayon`) behind `trait SourceAdapter` (`Tc3XmlAdapter` for `.plcproj`, `.tsproj`, `.sln`, `.TcPOU`, `.TcIO`, `.TcDUT`, `.TcGVL`).
  - Added `LineMap` physical XML line/column mapping, UTF-16 column alignment with Web UI, `notify` filesystem watcher (300 ms debounce emitting `workspace/filesChanged`), and line-delimited JSON-RPC 2.0 over UTF-8 `stdin`/`stdout`.
- **Shared TypeScript + Vite Canvas (`web-ui/`)**:
  - Zero-dependency runtime bundle (`dist/index.html`, `dist/assets/app.js`, `dist/assets/app.css`) with built-in IEC 61131-3 ST tokenizer (`src/syntax/iecst.ts`), GPU `translate3d` pan/zoom viewport, Minimap, and Canvas JSON v2 save/load (`src/persistence/canvasV2.ts`).
  - Flat Visual Studio Dark monochrome theme (`#1E1E1E` / `#252526` / `#2D2D30`, `1px` `#3E3E42` hairlines, single `#007ACC` accent, zero shadows/gradients/glows).
- **Thin Visual Studio 2022 & TcXaeShell 64Bit Host (`hosts/vs2022-vsix/`)**:
  - Embedded Edge WebView2 (`VisualizerToolWindowControl`) with airspace PNG snapshot handling (`PreviewSnapshot`), `CoreSidecarClient` on `.NET Framework 4.7.2`, and `VsTwinCatBridge` (`EnvDTE` active document / solution detection and *Show in IDE Editor*).
  - Added `ConfigureWebView2LoaderPath` using `CoreWebView2Environment.SetLoaderDllFolderPath` so native `WebView2Loader.dll` loads reliably inside **Beckhoff TcXaeShell 64Bit** (`17.x`, isolated shell).

### New Features & UX Improvements (vs `v0.1.3`)
- **Variable Inspector Tooltip**: Hovering 250 ms on any identifier in `.tc-code-body` queries `symbol/inspectVariable` and displays `name : typeName := initialValue`, `scope` (local, member, inherited `EXTENDS`, `STRUCT`/`UNION` field, `GVL`, `ENUM` literal), declaration line, doc comments, and quick **Jump to Decl / Open Type / Find Refs** actions.
- **Beckhoff-Parity Find References (Variable vs Type)**:
  - Distinguishes variable instances (`stVar`, `fbAxis`, `GVL_CoeSync.stControl`, `stCfg.fTargetPos`) from data types/symbols (`ST_CoeSyncControl`, `FB_Axis`, `Method`), returning only the variable's declaration and actual usage lines rather than unrelated instances sharing the same type.
  - Supports both clicking and dragging to highlight a variable name (`window.getSelection()`), resets identifier selection when clicking a card header, and labels the References drawer with the active variable or symbol name (`References for <name>`).
  - **Open All on Canvas** reuses/updates existing edges for the same `(source, target)` card pair instead of stacking duplicate edges.
- **Declaration-Line Anchored `Expand 1L / 2L` & `Link Open`**:
  - `graph/autoExpand` returns `anchorRange` prioritizing `VAR` declaration lines and `EXTENDS`/`IMPLEMENTS` headers before implementation call sites.
  - Collapsed `VAR ... END_VAR` blocks map all collapsed virtual lines to the collapsed summary pill so edges stay anchored cleanly instead of jumping to the card header.
  - Added SVG edge label collision avoidance (`resolveNonOverlappingLabelY`) so nearby focused edge labels automatically offset vertically instead of overlapping.
- **Downstream Subgraph Selection & Cascade Close**:
  - Double-clicking a card header selects the card and all reachable downstream linked cards on canvas (highlighting the subgraph's edges and minimap nodes).
  - Closing the root card (via `×` or context menu `Close Card & Linked`) closes the entire selected group; clicking empty canvas or pressing `Esc` clears multi-selection.
- **Canvas Controls, Defaults & Status Bar**:
  - Added **Clear View** button alongside `Fit All`, `Nodes`, `Save`, and `Load` in top-left floating controls.
  - Comments default to **Hidden** (`Comments: Hidden`) globally and propagate consistently to newly opened cards.
  - Added persistent **Active Solution** indicator (`Solution: <name>` with full path tooltip) in the bottom Status Bar via `workspace/load` (`workspaceName`, `workspacePath`).
  - Unified UI chrome typography (`Segoe UI`, weights `400`/`500`) across toolbars, pills, badges, edge labels, references metadata, and telemetry, reserving monospace (`Cascadia Code` / `JetBrains Mono` / `Consolas`) strictly for ST code and signatures.
  - Added **Hover-to-Scroll**, **Semantic Zoom LOD** (`< 45%` compact cards, `< 50%` hidden edge labels), **Git Diff** badges (`[M]`, `[A]`), and **GVL Read / GVL Write** badges.

### Removed / Out of Scope
- **Online / ADS Live Monitoring**: Explicitly out of scope; `v0.2.0` is 100% static source analysis and spatial diagramming.
- **Retired Legacy Directories**: Removed `src/TwinCAT.CodeVisualizer.Core/`, `src/TwinCAT.CodeVisualizer.Core.Tests/`, `web_visualizer/`, `jsstitcher/`, `AUTHOR`, `COPYING`, and `UPSTREAM_LICENSE.txt`.
- **TcXaeShell 32-bit (Build 4024 / VS 2017–2019)**: Current VSIX targets Visual Studio 2022 / TcXaeShell 64Bit (`17.x`, `amd64`).
