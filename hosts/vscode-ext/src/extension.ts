import * as fs from "node:fs";
import * as vscode from "vscode";
import { ActivityBarLauncher } from "./activityLauncher";
import { isSupportedTwinCatSource } from "./constants";
import { ActiveEditorTarget } from "./documentIndex";
import { VisualizerPanel } from "./visualizerPanel";
import { pickPreferredProjectInFolder } from "./webviewProtocol";

const LAUNCHER_VIEW_ID = "twincatVisualizer.launcher";

let currentPanel: VisualizerPanel | null = null;

function resolveFolderTarget(folderPath: string): string {
  try {
    const entries = fs.readdirSync(folderPath);
    return pickPreferredProjectInFolder(folderPath, entries);
  } catch {
    return folderPath;
  }
}

async function resolveWorkspaceForOpen(): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }

  if (folders.length === 1) {
    return resolveFolderTarget(folders[0].uri.fsPath);
  }

  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor && activeEditor.document.uri.scheme === "file") {
    const owning = vscode.workspace.getWorkspaceFolder(activeEditor.document.uri);
    if (owning) {
      return resolveFolderTarget(owning.uri.fsPath);
    }
  }

  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folderPath: folder.uri.fsPath,
    })),
    {
      placeHolder: "Select workspace folder to open in TwinCAT Source Code Visualizer",
    }
  );

  return picked ? resolveFolderTarget(picked.folderPath) : null;
}

function getOrCreatePanel(
  context: vscode.ExtensionContext,
  initialWorkspacePath: string | null
): VisualizerPanel {
  if (currentPanel) {
    currentPanel.reveal();
    return currentPanel;
  }

  const panel = new VisualizerPanel({
    extensionContext: context,
    initialWorkspacePath,
    onDisposed: () => {
      if (currentPanel === panel) {
        currentPanel = null;
      }
    },
  });
  currentPanel = panel;
  return panel;
}

function captureActiveTarget(resourceUri?: vscode.Uri): ActiveEditorTarget | null {
  if (
    resourceUri &&
    resourceUri.scheme === "file" &&
    isSupportedTwinCatSource(resourceUri.fsPath)
  ) {
    return { filePath: resourceUri.fsPath };
  }

  const active = vscode.window.activeTextEditor;
  if (
    active &&
    active.document.uri.scheme === "file" &&
    isSupportedTwinCatSource(active.document.uri.fsPath)
  ) {
    return {
      filePath: active.document.uri.fsPath,
      lineHint: active.selection.active.line + 1,
    };
  }

  return null;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "twincatVisualizer.open",
      async (resourceUri?: vscode.Uri) => {
        let targetPath: string | null = null;
        if (resourceUri && resourceUri.scheme === "file") {
          targetPath = fs.statSync(resourceUri.fsPath, { throwIfNoEntry: false })?.isDirectory()
            ? resolveFolderTarget(resourceUri.fsPath)
            : resourceUri.fsPath;
        } else if (!currentPanel) {
          targetPath = await resolveWorkspaceForOpen();
        }

        const existed = currentPanel !== null;
        const panel = getOrCreatePanel(context, targetPath);
        if (existed && targetPath) {
          await panel.loadWorkspacePath(targetPath);
        }
      }
    ),
    vscode.commands.registerCommand(
      "twincatVisualizer.visualizeActive",
      async (resourceUri?: vscode.Uri) => {
        const preCaptured = captureActiveTarget(resourceUri);
        let initialWorkspace: string | null = null;
        if (!currentPanel) {
          if (preCaptured) {
            const owning = vscode.workspace.getWorkspaceFolder(
              vscode.Uri.file(preCaptured.filePath)
            );
            if (owning) {
              initialWorkspace = resolveFolderTarget(owning.uri.fsPath);
            }
          }
          if (!initialWorkspace) {
            initialWorkspace = await resolveWorkspaceForOpen();
          }
        }

        const panel = getOrCreatePanel(context, initialWorkspace);
        await panel.visualizeTarget(preCaptured);
      }
    )
  );

  const launcherView = vscode.window.createTreeView<vscode.TreeItem>(LAUNCHER_VIEW_ID, {
    treeDataProvider: {
      getTreeItem: (item: vscode.TreeItem) => item,
      getChildren: () => [],
    },
  });
  const activityLauncher = new ActivityBarLauncher({
    openVisualizer: () => vscode.commands.executeCommand("twincatVisualizer.open"),
  });
  const onLauncherVisibility = launcherView.onDidChangeVisibility((ev) => {
    void activityLauncher.handleVisibilityChange(ev.visible).catch(() => {});
  });
  context.subscriptions.push(launcherView, onLauncherVisibility);

  if (launcherView.visible) {
    void activityLauncher.handleVisibilityChange(true).catch(() => {});
  }
}

export async function deactivate(): Promise<void> {
  const panel = currentPanel;
  currentPanel = null;
  if (panel) {
    await panel.disposeAsync();
  }
}
