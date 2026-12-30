import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  MAX_CANVAS_FILE_BYTES,
  MAX_PENDING_WEBVIEW_MESSAGES,
  RESTORE_FLUSH_TIMEOUT_MS,
  WORKSPACE_LOAD_TIMEOUT_MS,
  isSupportedTwinCatProject,
  isSupportedTwinCatSource,
  normalizePathKey,
  resolveSidecarBinaryPath,
} from "./constants";
import { ActiveEditorTarget, DirtyStatePayload } from "./documentIndex";
import { DocumentTracker } from "./documentTracker";
import { SidecarClient } from "./sidecarClient";
import {
  buildWebviewHtml,
  classifyWebviewMessage,
  getSnapshotStorageKey,
  resolveThemeClass,
} from "./webviewProtocol";

interface VisualizerPanelOptions {
  extensionContext: vscode.ExtensionContext;
  initialWorkspacePath: string | null;
  onDisposed: () => void;
}

export class VisualizerPanel {
  public static readonly viewType = "twincatSourceCodeVisualizer";

  private readonly context: vscode.ExtensionContext;
  private readonly panel: vscode.WebviewPanel;
  private readonly documentTracker: DocumentTracker;
  private readonly onDisposed: () => void;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingMessages: string[] = [];

  private sidecar: SidecarClient | null = null;
  private sidecarUnsubRaw: (() => void) | null = null;
  private sidecarUnsubExit: (() => void) | null = null;
  private currentWorkspacePath = "";
  private desiredWorkspacePath: string | null = null;
  private workspaceLoaded = false;
  private lastSummary: unknown = null;
  private isUiReady = false;
  private awaitingRestore = false;
  private restoreFlushTimer: NodeJS.Timeout | null = null;
  private loadGeneration = 0;
  private loadInFlight: Promise<void> | null = null;
  private loadInFlightPath = "";
  private disposed = false;

  constructor(options: VisualizerPanelOptions) {
    this.context = options.extensionContext;
    this.desiredWorkspacePath = options.initialWorkspacePath;
    this.onDisposed = options.onDisposed;

    const mediaWebUiRoot = path.join(this.context.extensionPath, "media", "web-ui");
    const mediaWebUiUri = vscode.Uri.file(mediaWebUiRoot);

    this.panel = vscode.window.createWebviewPanel(
      VisualizerPanel.viewType,
      "TwinCAT Source Code Visualizer",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [mediaWebUiUri],
      }
    );

    const iconPath = path.join(this.context.extensionPath, "resources", "icon.png");
    if (fs.existsSync(iconPath)) {
      this.panel.iconPath = vscode.Uri.file(iconPath);
    }

    this.documentTracker = new DocumentTracker({
      onDirtyStateChanged: (payload: DirtyStatePayload) => {
        this.postNotification("host/dirtyStateChanged", payload);
      },
      onFilesChanged: (paths: string[]) => {
        void this.syncFilesToSidecar(paths);
      },
    });

    this.panel.webview.html = this.renderWebviewHtml(mediaWebUiRoot);

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg: unknown) => {
        void this.handleWebviewMessage(msg);
      }),
      vscode.window.onDidChangeActiveColorTheme(() => {
        this.syncTheme();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders((ev) => {
        void this.handleWorkspaceFoldersChanged(ev);
      }),
      this.panel.onDidDispose(() => {
        void this.cleanupAndDispose();
      })
    );
  }

  reveal(): void {
    if (!this.disposed) {
      this.panel.reveal(vscode.ViewColumn.One);
    }
  }

  async loadWorkspacePath(targetPath: string, isRecovery = false): Promise<void> {
    if (this.disposed || !targetPath || !targetPath.trim()) {
      return;
    }

    const normKey = normalizePathKey(targetPath);
    if (!isRecovery && this.loadInFlight && this.loadInFlightPath === normKey) {
      await this.loadInFlight;
      return;
    }

    const gen = ++this.loadGeneration;
    this.desiredWorkspacePath = targetPath;
    const task = this.loadWorkspaceInternal(targetPath, normKey, gen, isRecovery);
    this.loadInFlight = task;
    this.loadInFlightPath = normKey;

    try {
      await task;
    } finally {
      if (this.loadGeneration === gen) {
        this.loadInFlight = null;
        this.loadInFlightPath = "";
      }
    }
  }

  async visualizeTarget(target: ActiveEditorTarget | null): Promise<void> {
    if (this.disposed) {
      return;
    }

    const resolvedTarget = target ?? this.documentTracker.getActiveTwinCatTarget();
    if (!resolvedTarget || !resolvedTarget.filePath) {
      this.postHostStatus(
        "No active TwinCAT document found. Open a .TcPOU/.TcDUT/.TcGVL/.TcIO/.plc/.st file first."
      );
      return;
    }

    if (!this.workspaceLoaded) {
      const fallbackWorkspace =
        this.desiredWorkspacePath ??
        this.findWorkspaceRootForFile(resolvedTarget.filePath) ??
        path.dirname(resolvedTarget.filePath);
      await this.loadWorkspacePath(fallbackWorkspace);
      if (this.disposed || !this.workspaceLoaded) {
        return;
      }
    }

    const sidecar = await this.ensureSidecarAndWorkspace();
    if (!sidecar || this.disposed) {
      return;
    }

    const gen = this.loadGeneration;
    try {
      const params: Record<string, unknown> = {
        uriOrName: resolvedTarget.filePath,
      };
      if (
        typeof resolvedTarget.lineHint === "number" &&
        Number.isFinite(resolvedTarget.lineHint) &&
        resolvedTarget.lineHint >= 1
      ) {
        params.lineHint = Math.floor(resolvedTarget.lineHint);
      }

      const outline = await sidecar.call<unknown>("symbol/getOutline", params);
      if (this.disposed || gen !== this.loadGeneration) {
        return;
      }

      if (!outline) {
        this.postHostStatus(
          `Active file is not a supported TwinCAT source: ${path.basename(resolvedTarget.filePath)}`
        );
        return;
      }

      this.postNotification("host/openOutline", outline);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Visualize failed: ${msg}`);
    }
  }

  async disposeAsync(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.panel.dispose();
    await this.cleanupAndDispose();
  }

  private renderWebviewHtml(mediaWebUiRoot: string): string {
    const indexPath = path.join(mediaWebUiRoot, "index.html");
    if (!fs.existsSync(indexPath)) {
      return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>TwinCAT Source Code Visualizer</title>
</head>
<body style="margin:0;padding:24px;background:#1e1e1e;color:#d4d4d4;font-family:'Segoe UI',sans-serif;">
  <h3 style="margin:0 0 8px 0;font-weight:500;">Web UI assets missing</h3>
  <p style="margin:0;color:#9d9d9d;">Expected <code>media/web-ui/index.html</code>. Rebuild with <code>scripts/build.ps1 -Target VsCode</code>.</p>
</body>
</html>`;
    }

    const rawHtml = fs.readFileSync(indexPath, "utf8");
    return buildWebviewHtml(rawHtml, this.panel.webview.cspSource, (relPath) => {
      const absAsset = path.join(mediaWebUiRoot, relPath);
      return this.panel.webview.asWebviewUri(vscode.Uri.file(absAsset)).toString();
    });
  }

  private ensureSidecar(): { client: SidecarClient; restarted: boolean } | null {
    if (this.disposed) {
      return null;
    }
    if (this.sidecar && this.sidecar.isRunning) {
      return { client: this.sidecar, restarted: false };
    }

    const restarted = this.sidecar !== null;
    this.detachSidecar();

    const binaryPath = resolveSidecarBinaryPath(this.context.extensionPath);
    if (!fs.existsSync(binaryPath)) {
      this.postHostStatus(
        `Analysis core binary not found: ${binaryPath}. Run prepare-assets / build first.`
      );
      return null;
    }

    const client = new SidecarClient(binaryPath);
    this.sidecar = client;
    this.sidecarUnsubRaw = client.onRawMessage((line) => {
      this.handleSidecarRawMessage(line);
    });
    this.sidecarUnsubExit = client.onExit((reason) => {
      if (this.sidecar === client) {
        this.workspaceLoaded = false;
      }
      if (!this.disposed) {
        this.postHostStatus(`Analysis core stopped: ${reason}`);
      }
    });

    try {
      client.start();
      return { client, restarted };
    } catch (err) {
      this.detachSidecar();
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Failed to start analysis core: ${msg}`);
      return null;
    }
  }

  private detachSidecar(): void {
    this.sidecarUnsubRaw?.();
    this.sidecarUnsubRaw = null;
    this.sidecarUnsubExit?.();
    this.sidecarUnsubExit = null;
    const existing = this.sidecar;
    this.sidecar = null;
    if (existing) {
      existing.dispose();
    }
  }

  private async ensureSidecarAndWorkspace(): Promise<SidecarClient | null> {
    if (this.disposed) {
      return null;
    }

    const started = this.ensureSidecar();
    if (!started) {
      return null;
    }

    if (started.restarted && this.currentWorkspacePath) {
      await this.loadWorkspacePath(this.currentWorkspacePath, true);
      return this.sidecar && this.sidecar.isRunning ? this.sidecar : null;
    }

    return started.client;
  }

  private async loadWorkspaceInternal(
    targetPath: string,
    normKey: string,
    gen: number,
    isRecovery: boolean
  ): Promise<void> {
    const started = this.ensureSidecar();
    if (!started || this.disposed || gen !== this.loadGeneration) {
      return;
    }

    try {
      const summary = await started.client.call<unknown>(
        "workspace/load",
        { path: targetPath },
        WORKSPACE_LOAD_TIMEOUT_MS
      );
      if (this.disposed || gen !== this.loadGeneration) {
        return;
      }

      this.currentWorkspacePath = normKey;
      this.workspaceLoaded = true;
      this.lastSummary = summary;
      this.documentTracker.updateFromSummary(summary);
      this.postNotification("host/workspaceLoaded", summary);
      this.documentTracker.publishDirtyState(false);

      if (isRecovery || started.restarted) {
        this.postHostStatus("Analysis core restarted.");
      }
    } catch (err) {
      if (this.disposed || gen !== this.loadGeneration) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Workspace load failed: ${msg}`);
    }
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    if (this.disposed) {
      return;
    }

    const classified = classifyWebviewMessage(raw);
    switch (classified.kind) {
      case "invalid":
      case "reject_reserved_id":
        return;

      case "host":
        await this.handleHostAction(classified.method, classified.params);
        return;

      case "reject_method":
        if (classified.id !== undefined && classified.id !== null) {
          this.postRpcError(
            classified.id,
            -32601,
            `RPC method '${classified.method}' is not permitted from WebView.`
          );
        }
        return;

      case "forward": {
        const sidecar = await this.ensureSidecarAndWorkspace();
        if (!sidecar) {
          if (classified.id !== undefined && classified.id !== null) {
            this.postRpcError(classified.id, -32000, "Analysis core is unavailable.");
          }
          return;
        }
        const ok = sidecar.sendRawJson(classified.rawJson);
        if (!ok && classified.id !== undefined && classified.id !== null) {
          this.postRpcError(
            classified.id,
            -32000,
            "Failed to send request to analysis core."
          );
        }
        return;
      }
    }
  }

  private async handleHostAction(
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    switch (method) {
      case "host/ready":
        await this.handleHostReady();
        return;

      case "host/stateSnapshot": {
        if (!this.awaitingRestore && typeof params.json === "string" && params.json.trim()) {
          const storageKey = getSnapshotStorageKey(this.currentWorkspacePath);
          await this.context.workspaceState.update(storageKey, params.json);
        }
        return;
      }

      case "host/restoreComplete":
        this.completeRestoreAndFlush();
        return;

      case "host/pickWorkspace":
        await this.handlePickWorkspace();
        return;

      case "host/refreshWorkspace":
        await this.handleRefreshWorkspace();
        return;

      case "host/visualizeActive":
        await this.visualizeTarget(null);
        return;

      case "host/openRawSource": {
        const uri = typeof params.uri === "string" ? params.uri : "";
        const line =
          typeof params.line === "number" && Number.isFinite(params.line) ? params.line : 0;
        const sidecar = await this.ensureSidecarAndWorkspace();
        const warning = await this.documentTracker.openSourceLocation(sidecar, uri, line);
        if (warning) {
          this.postHostStatus(warning);
        }
        return;
      }

      case "host/saveCanvas":
        await this.handleSaveCanvas(params);
        return;

      case "host/loadCanvas":
        await this.handleLoadCanvas();
        return;

      case "host/saveAllDocuments": {
        const saved = await this.documentTracker.saveAllDirtyTwinCatDocuments();
        if (saved > 0) {
          this.postHostStatus(`Saved ${saved} TwinCAT PLC document(s).`);
        } else {
          this.postHostStatus("All TwinCAT documents are already saved.");
        }
        return;
      }
    }
  }

  private async handleHostReady(): Promise<void> {
    this.isUiReady = true;
    this.syncTheme();

    const target = this.desiredWorkspacePath;
    if (
      this.workspaceLoaded &&
      this.sidecar?.isRunning &&
      this.lastSummary &&
      (!target || normalizePathKey(target) === this.currentWorkspacePath)
    ) {
      let summaryToSend = this.lastSummary;
      try {
        const fresh = await this.sidecar.call<unknown>("workspace/getSummary", {}, 10_000);
        if (this.disposed) {
          return;
        }
        if (fresh) {
          this.lastSummary = fresh;
          summaryToSend = fresh;
        }
      } catch {
        // Fall back to cached summary.
      }
      this.documentTracker.updateFromSummary(summaryToSend);
      this.postNotification("host/workspaceLoaded", summaryToSend);
      this.documentTracker.publishDirtyState(false);
    } else if (target) {
      await this.loadWorkspacePath(target);
      if (this.disposed) {
        return;
      }
    }

    let startedRestore = false;
    const storageKey = getSnapshotStorageKey(this.currentWorkspacePath);
    const snapshotJson = this.context.workspaceState.get<string>(storageKey);
    if (snapshotJson && snapshotJson.trim()) {
      try {
        const parsed = JSON.parse(snapshotJson) as unknown;
        this.awaitingRestore = true;
        startedRestore = true;
        this.postNotificationNow("host/beginRestore", {});
        this.postNotificationNow("host/restoreCanvas", parsed);
        this.scheduleRestoreFlushTimeout();
      } catch {
        this.awaitingRestore = false;
        await this.context.workspaceState.update(storageKey, undefined);
      }
    }

    if (!startedRestore) {
      this.flushPendingMessages();
    }

    this.documentTracker.publishDirtyState(true);
  }

  private async handlePickWorkspace(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: "Select TwinCAT Project (.sln / .tsproj / .plcproj / .tpproj) or Folder",
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: true,
      filters: {
        "TwinCAT Files": [
          "sln",
          "tsproj",
          "plcproj",
          "tpproj",
          "TcPOU",
          "TcDUT",
          "TcGVL",
          "TcIO",
          "plc",
          "st",
        ],
        "All Files": ["*"],
      },
    });

    if (picked && picked.length > 0 && picked[0].scheme === "file") {
      await this.loadWorkspacePath(picked[0].fsPath);
    }
  }

  private async handleRefreshWorkspace(): Promise<void> {
    if (!this.workspaceLoaded) {
      if (this.desiredWorkspacePath) {
        await this.loadWorkspacePath(this.desiredWorkspacePath);
      } else {
        this.postHostStatus("Load a TwinCAT solution or project first.");
      }
      return;
    }

    const sidecar = await this.ensureSidecarAndWorkspace();
    if (!sidecar || this.disposed) {
      return;
    }

    try {
      const payload = await sidecar.call<{
        summary?: unknown;
        objectsUpdated?: unknown;
        gitStatuses?: Record<string, string>;
      }>("workspace/reload", {}, WORKSPACE_LOAD_TIMEOUT_MS);
      if (this.disposed) {
        return;
      }

      if (payload?.summary) {
        this.lastSummary = payload.summary;
        this.documentTracker.updateFromSummary(payload.summary);
      }
      this.postNotification("host/workspaceRefreshed", payload);
      this.documentTracker.publishDirtyState(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Refresh failed: ${msg}`);
    }
  }

  private async handleSaveCanvas(params: Record<string, unknown>): Promise<void> {
    const json = typeof params.json === "string" ? params.json : "{}";
    const uri = await vscode.window.showSaveDialog({
      title: "Save TwinCAT Diagram Canvas (v2)",
      filters: { "Canvas JSON": ["json"] },
      defaultUri: vscode.Uri.file(
        path.join(
          this.currentWorkspacePath ? path.dirname(this.currentWorkspacePath) : process.cwd(),
          "twincat-diagram-v2.json"
        )
      ),
    });

    if (!uri) {
      return;
    }

    if (path.extname(uri.fsPath).toLowerCase() !== ".json") {
      this.postHostStatus("Canvas can only be saved as .json");
      return;
    }

    try {
      fs.writeFileSync(uri.fsPath, json, "utf8");
      this.postHostStatus(`Saved canvas to ${path.basename(uri.fsPath)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Failed to save canvas: ${msg}`);
    }
  }

  private async handleLoadCanvas(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: "Load TwinCAT Diagram Canvas (v2)",
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: { "Canvas JSON": ["json"] },
    });

    if (!picked || picked.length === 0) {
      return;
    }

    const filePath = picked[0].fsPath;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_CANVAS_FILE_BYTES) {
        this.postHostStatus("Canvas file exceeds 32 MB limit.");
        return;
      }

      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as unknown;
      this.postNotification("host/restoreCanvas", parsed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.postHostStatus(`Failed to load canvas: ${msg}`);
    }
  }

  private async syncFilesToSidecar(paths: string[]): Promise<void> {
    if (this.disposed || !this.workspaceLoaded || !this.sidecar?.isRunning || paths.length === 0) {
      return;
    }
    try {
      await this.sidecar.call("workspace/syncFiles", { paths }, 15_000);
    } catch {
      // Ignore transient sync failures; user can trigger Refresh.
    }
  }

  private handleSidecarRawMessage(line: string): void {
    if (this.disposed) {
      return;
    }

    if (line.includes('"workspace/objectsUpdated"')) {
      try {
        const msg = JSON.parse(line) as { method?: string; params?: unknown };
        if (msg.method === "workspace/objectsUpdated") {
          this.documentTracker.updateFromObjectsUpdated(msg.params);
        }
      } catch {
        // Relay line even if parsing metadata fails.
      }
    }

    this.postRawJson(line);
  }

  private async handleWorkspaceFoldersChanged(
    ev: vscode.WorkspaceFoldersChangeEvent
  ): Promise<void> {
    if (this.disposed || !this.currentWorkspacePath) {
      return;
    }

    const removedCurrent = ev.removed.some((folder) => {
      const folderKey = normalizePathKey(folder.uri.fsPath);
      return (
        this.currentWorkspacePath === folderKey ||
        this.currentWorkspacePath.startsWith(folderKey + path.sep.toLowerCase())
      );
    });

    if (!removedCurrent) {
      return;
    }

    this.loadGeneration++;
    this.workspaceLoaded = false;
    this.lastSummary = null;
    this.currentWorkspacePath = "";
    this.desiredWorkspacePath = null;
    this.documentTracker.clearIndex();

    if (this.sidecar?.isRunning) {
      try {
        await this.sidecar.call("workspace/unload", {}, 5_000);
      } catch {
        this.detachSidecar();
      }
    }
    this.postNotification("host/workspaceCleared", {});
  }

  private findWorkspaceRootForFile(filePath: string): string | null {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return null;
    }
    const targetKey = normalizePathKey(filePath);
    for (const folder of folders) {
      const folderKey = normalizePathKey(folder.uri.fsPath);
      if (targetKey === folderKey || targetKey.startsWith(folderKey + path.sep.toLowerCase())) {
        return folder.uri.fsPath;
      }
    }
    return null;
  }

  private syncTheme(): void {
    const kind = vscode.window.activeColorTheme.kind;
    const isLight =
      kind === vscode.ColorThemeKind.Light ||
      kind === vscode.ColorThemeKind.HighContrastLight;
    this.postNotification("host/setTheme", { themeClass: resolveThemeClass(isLight) });
  }

  private scheduleRestoreFlushTimeout(): void {
    this.cancelRestoreFlushTimer();
    this.restoreFlushTimer = setTimeout(() => {
      this.restoreFlushTimer = null;
      if (!this.disposed && this.awaitingRestore) {
        this.completeRestoreAndFlush();
      }
    }, RESTORE_FLUSH_TIMEOUT_MS);
    this.restoreFlushTimer.unref?.();
  }

  private cancelRestoreFlushTimer(): void {
    if (this.restoreFlushTimer !== null) {
      clearTimeout(this.restoreFlushTimer);
      this.restoreFlushTimer = null;
    }
  }

  private completeRestoreAndFlush(): void {
    this.cancelRestoreFlushTimer();
    this.awaitingRestore = false;
    this.flushPendingMessages();
  }

  private flushPendingMessages(): void {
    if (this.disposed || !this.isUiReady || this.awaitingRestore) {
      return;
    }
    while (this.pendingMessages.length > 0) {
      const next = this.pendingMessages.shift() as string;
      void this.panel.webview.postMessage(next);
    }
  }

  private postHostStatus(text: string): void {
    this.postNotification("host/status", { text });
  }

  private postRpcError(id: unknown, code: number, message: string): void {
    this.postRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code, message },
      })
    );
  }

  private postNotification(method: string, params: unknown): void {
    this.postRawJson(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  private postNotificationNow(method: string, params: unknown): void {
    if (this.disposed) {
      return;
    }
    void this.panel.webview.postMessage(
      JSON.stringify({ jsonrpc: "2.0", method, params })
    );
  }

  private postRawJson(rawJson: string): void {
    if (this.disposed) {
      return;
    }
    if (!this.isUiReady || this.awaitingRestore) {
      if (this.pendingMessages.length >= MAX_PENDING_WEBVIEW_MESSAGES) {
        this.pendingMessages.shift();
      }
      this.pendingMessages.push(rawJson);
      return;
    }
    void this.panel.webview.postMessage(rawJson);
  }

  private async cleanupAndDispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancelRestoreFlushTimer();
    this.pendingMessages.length = 0;

    while (this.disposables.length > 0) {
      const item = this.disposables.pop();
      item?.dispose();
    }
    this.documentTracker.dispose();

    const sidecar = this.sidecar;
    this.sidecar = null;
    this.sidecarUnsubRaw?.();
    this.sidecarUnsubRaw = null;
    this.sidecarUnsubExit?.();
    this.sidecarUnsubExit = null;

    if (sidecar) {
      await sidecar.unloadAndDispose();
    }

    this.onDisposed();
  }
}

export function isOpenableTwinCatPath(filePath: string): boolean {
  return isSupportedTwinCatProject(filePath) || isSupportedTwinCatSource(filePath);
}
