import * as fs from "node:fs";
import * as vscode from "vscode";
import { isSupportedTwinCatSource } from "./constants";
import {
  ActiveEditorTarget,
  DirtyStatePayload,
  FileObjectIndex,
  ToPhysicalLineResult,
  filterSyncablePaths,
  resolveTargetPhysicalPosition,
} from "./documentIndex";
import { SidecarClient } from "./sidecarClient";

export interface DocumentTrackerCallbacks {
  onDirtyStateChanged(payload: DirtyStatePayload): void;
  onFilesChanged(paths: string[]): void;
}

export class DocumentTracker implements vscode.Disposable {
  private readonly callbacks: DocumentTrackerCallbacks;
  private readonly index = new FileObjectIndex();
  private readonly disposables: vscode.Disposable[] = [];
  private lastDirtyFingerprint = "";
  private lastActiveTarget: ActiveEditorTarget | null = null;

  constructor(callbacks: DocumentTrackerCallbacks) {
    this.callbacks = callbacks;
    this.captureEditorTarget(vscode.window.activeTextEditor);

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.captureEditorTarget(editor);
      }),
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        this.captureEditorTarget(ev.textEditor);
      }),
      vscode.workspace.onDidChangeTextDocument(() => {
        this.publishDirtyState(false);
      }),
      vscode.workspace.onDidOpenTextDocument(() => {
        this.publishDirtyState(false);
      }),
      vscode.workspace.onDidCloseTextDocument(() => {
        this.publishDirtyState(false);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.publishDirtyState(false);
        if (doc.uri.scheme !== "file") {
          return;
        }
        const syncPaths = filterSyncablePaths([doc.uri.fsPath]);
        if (syncPaths.length > 0) {
          this.callbacks.onFilesChanged(syncPaths);
        }
      }),
      vscode.workspace.onDidCreateFiles((ev) => {
        const syncPaths = filterSyncablePaths(
          ev.files.filter((u) => u.scheme === "file").map((u) => u.fsPath)
        );
        if (syncPaths.length > 0) {
          this.callbacks.onFilesChanged(syncPaths);
        }
      }),
      vscode.workspace.onDidDeleteFiles((ev) => {
        const syncPaths = filterSyncablePaths(
          ev.files.filter((u) => u.scheme === "file").map((u) => u.fsPath)
        );
        if (syncPaths.length > 0) {
          this.callbacks.onFilesChanged(syncPaths);
        }
      }),
      vscode.workspace.onDidRenameFiles((ev) => {
        const raw: string[] = [];
        for (const pair of ev.files) {
          if (pair.oldUri.scheme === "file") {
            raw.push(pair.oldUri.fsPath);
          }
          if (pair.newUri.scheme === "file") {
            raw.push(pair.newUri.fsPath);
          }
        }
        const syncPaths = filterSyncablePaths(raw);
        if (syncPaths.length > 0) {
          this.callbacks.onFilesChanged(syncPaths);
        }
      })
    );
  }

  updateFromSummary(summary: unknown): void {
    this.index.updateFromSummary(summary);
    this.publishDirtyState(false);
  }

  updateFromObjectsUpdated(payload: unknown): void {
    this.index.updateFromObjectsUpdated(payload);
    this.publishDirtyState(false);
  }

  clearIndex(): void {
    this.index.clear();
    this.lastDirtyFingerprint = "";
  }

  publishDirtyState(force = false): DirtyStatePayload {
    const dirtyPaths: string[] = [];
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === "file" && doc.isDirty && isSupportedTwinCatSource(doc.uri.fsPath)) {
        dirtyPaths.push(doc.uri.fsPath);
      }
    }

    const { payload, fingerprint } = this.index.computeDirtyState(dirtyPaths);
    if (force || fingerprint !== this.lastDirtyFingerprint) {
      this.lastDirtyFingerprint = fingerprint;
      this.callbacks.onDirtyStateChanged(payload);
    }
    return payload;
  }

  getActiveTwinCatTarget(): ActiveEditorTarget | null {
    const active = vscode.window.activeTextEditor;
    if (
      active &&
      active.document.uri.scheme === "file" &&
      isSupportedTwinCatSource(active.document.uri.fsPath)
    ) {
      const target: ActiveEditorTarget = {
        filePath: active.document.uri.fsPath,
        lineHint: active.selection.active.line + 1,
      };
      this.lastActiveTarget = target;
      return target;
    }

    if (this.lastActiveTarget && fs.existsSync(this.lastActiveTarget.filePath)) {
      return this.lastActiveTarget;
    }

    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === "file" && isSupportedTwinCatSource(doc.uri.fsPath)) {
        const target: ActiveEditorTarget = { filePath: doc.uri.fsPath };
        this.lastActiveTarget = target;
        return target;
      }
    }

    return null;
  }

  async saveAllDirtyTwinCatDocuments(): Promise<number> {
    let savedCount = 0;
    const targets = vscode.workspace.textDocuments.filter(
      (doc) => doc.uri.scheme === "file" && doc.isDirty && isSupportedTwinCatSource(doc.uri.fsPath)
    );

    for (const doc of targets) {
      try {
        if (await doc.save()) {
          savedCount++;
        }
      } catch {
        // Continue saving remaining TwinCAT documents if one fails.
      }
    }

    this.publishDirtyState(false);
    return savedCount;
  }

  async openSourceLocation(
    sidecar: SidecarClient | null,
    uri: string,
    line0: number
  ): Promise<string | null> {
    let toPhysical: ToPhysicalLineResult | null = null;
    if (sidecar && sidecar.isRunning && uri) {
      try {
        toPhysical = await sidecar.call<ToPhysicalLineResult | null>("symbol/toPhysicalLine", {
          uri,
          line: 0,
        });
      } catch {
        toPhysical = null;
      }
    }

    const target = resolveTargetPhysicalPosition(toPhysical, uri, line0);
    if (!target) {
      return "Unable to resolve source file location.";
    }
    if (!isSupportedTwinCatSource(target.filePath)) {
      return `Unsupported source file: ${target.filePath}`;
    }
    if (!fs.existsSync(target.filePath)) {
      return `Source file not found: ${target.filePath}`;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.filePath));
      const clampedLine = Math.min(Math.max(0, target.line0), Math.max(0, doc.lineCount - 1));
      const clampedCol = Math.max(0, target.col0);
      const pos = new vscode.Position(clampedLine, clampedCol);
      const range = new vscode.Range(pos, pos);
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        preserveFocus: false,
        selection: range,
      });
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Failed to open source file: ${msg}`;
    }
  }

  dispose(): void {
    while (this.disposables.length > 0) {
      const item = this.disposables.pop();
      item?.dispose();
    }
    this.index.clear();
    this.lastDirtyFingerprint = "";
    this.lastActiveTarget = null;
  }

  private captureEditorTarget(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      return;
    }
    const doc = editor.document;
    if (doc.uri.scheme === "file" && isSupportedTwinCatSource(doc.uri.fsPath)) {
      this.lastActiveTarget = {
        filePath: doc.uri.fsPath,
        lineHint: editor.selection.active.line + 1,
      };
    }
  }
}
