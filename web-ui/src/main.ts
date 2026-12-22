import "./styles.css";
import { HostBridge } from "./bridge/hostBridge.ts";
import { simulateMockSaveInsertLines } from "./bridge/mockFixture.ts";
import { computeAutoLayout, type AutoLayoutCardInput } from "./canvas/autoLayout.ts";
import { EdgesSvgLayer, type EdgeCardBox } from "./canvas/edgesSvg.ts";
import { CanvasViewport, type CardWorldRect } from "./canvas/viewport.ts";
import { CanvasControls } from "./components/CanvasControls.ts";
import { CodeCard, type GvlAccessClickInfo } from "./components/CodeCard.ts";
import { ContextMenu } from "./components/ContextMenu.ts";
import { EdgeRefsPopover } from "./components/EdgeRefsPopover.ts";
import { ReferencesPanel } from "./components/ReferencesPanel.ts";
import { StatusBar } from "./components/StatusBar.ts";
import { Toolbar } from "./components/Toolbar.ts";
import { VariableTooltip } from "./components/VariableTooltip.ts";
import { exportCanvasV2, normalizeEdgeKind, sanitizeCanvasV2 } from "./persistence/canvasV2.ts";
import type {
  AutoExpandGraphDto,
  CanvasEdgeModel,
  DirtyStateChangedNotificationDto,
  EdgeKind,
  EdgeOccurrenceDto,
  LoadWorkspaceResultDto,
  ObjectsUpdatedNotificationDto,
  OpenWindowLinkDto,
  OutlineFileDto,
  OutlineSymbolDto,
  ReferenceMatchDto,
  ResolveDefinitionResultDto,
  ResolveParentResultDto,
  VariableInspectionDto,
  WorkspaceObjectSummaryDto
} from "./types.ts";

class VisualizerApp {
  private readonly bridge = new HostBridge();
  private readonly toolbar: Toolbar;
  private readonly viewport: CanvasViewport;
  private readonly canvasControls: CanvasControls;
  private readonly edgesLayer: EdgesSvgLayer;
  private readonly refsPanel: ReferencesPanel;
  private readonly statusBar: StatusBar;
  private readonly variableTooltip: VariableTooltip;
  private readonly edgeRefsPopover: EdgeRefsPopover;
  private readonly contextMenu = new ContextMenu();
  private readonly cards = new Map<string, CodeCard>();
  private readonly edges: CanvasEdgeModel[] = [];
  private workspaceObjects: WorkspaceObjectSummaryDto[] = [];
  private selectedUri: string | null = null;
  private selectedUris = new Set<string>();
  private selectionSource: "none" | "single" | "downstream" | "marquee" | "ctrlClick" = "none";
  private cascadeRootUri: string | null = null;
  private hoveredUri: string | null = null;
  private globalCommentsHidden = true;
  private groupRefsEnabled = false;
  private autoLayoutRunning = false;
  private layoutGeneration = 0;
  private activeRestoreGen = 0;
  private syncGeneration = 0;
  private lastZoom = 1;
  private lastPanX = 0;
  private lastPanY = 0;
  private dragSnapshot: Array<{ card: CodeCard; startX: number; startY: number }> = [];
  private scrollInteractingUris = new Set<string>();
  private scrollSettleTimer: number | null = null;
  private dirtyFiles = new Set<string>();
  private dirtyObjectIds = new Set<string>();
  private lastCompactLod = false;
  private lastCompactSyncedZoom = 1;
  private snapshotTimer: number | null = null;
  private suppressSnapshots = false;

  constructor(rootEl: HTMLElement) {
    this.toolbar = new Toolbar(rootEl, {
      onLoadWorkspace: () => this.handlePickWorkspace(),
      onRefreshWorkspace: () => void this.refreshWorkspace(),
      onVisualizeActive: () => this.bridge.notifyHost("host/visualizeActive"),
      onProjectOverview: () => this.openProjectOverview(),
      onOpenObject: (name) => this.openObjectByName(name),
      onExpand: (name) => {
        if (this.isOnlyOverviewSelected()) {
          this.statusBar.setStatus("Overview card cannot be expanded.");
          return;
        }
        void this.expandObject(name, 1);
      },
      onLinkOpen: (mode) => this.linkOpenWindows(null, mode),
      onClearLinks: () => this.clearLinks(null),
      onFindRefs: () => this.triggerFindReferencesFromSelection(),
      onToggleEdgeStyle: (style) => {
        this.edgesLayer.setEdgeStyle(style);
        this.statusBar.setEdgeStyle(style);
        this.scheduleHostStateSnapshot();
      },
      onToggleEdgeLabels: (show) => {
        if (!show) {
          this.edgeRefsPopover.hide();
        }
        this.edgesLayer.setShowEdgeLabels(show);
      },
      onToggleGroupRefs: (enabled) => {
        this.groupRefsEnabled = enabled;
        this.edgesLayer.setGroupRefs(enabled);
        if (!enabled) {
          this.edgeRefsPopover.hide();
        }
        this.syncSecondaryRefDots();
        this.scheduleHostStateSnapshot();
        this.statusBar.setStatus(
          enabled
            ? this.edgesLayer.getShowEdgeLabels()
              ? "Group Refs: On."
              : "Group Refs: On — switch Labels to Shown to click (+N) pills."
            : "Group Refs: Off."
        );
      },
      onToggleComments: () => this.toggleGlobalComments()
    });

    const stage = document.createElement("div");
    stage.className = "tc-main-stage";
    rootEl.appendChild(stage);

    this.viewport = new CanvasViewport(
      stage,
      (state, isCompact) => {
        const zoomChanged = Math.abs(state.zoom - this.lastZoom) > 1e-4;
        const panChanged =
          Math.abs(state.x - this.lastPanX) > 0.5 || Math.abs(state.y - this.lastPanY) > 0.5;
        if (zoomChanged) {
          this.lastZoom = state.zoom;
          this.variableTooltip?.hide();
        }
        if (zoomChanged || panChanged) {
          this.lastPanX = state.x;
          this.lastPanY = state.y;
          this.edgeRefsPopover?.hide();
        }
        this.edgesLayer?.setZoom(state.zoom);
        if (isCompact !== this.lastCompactLod) {
          this.lastCompactLod = isCompact;
          this.lastCompactSyncedZoom = state.zoom;
          this.syncViewportAndEdges();
        } else if (
          isCompact &&
          zoomChanged &&
          Math.abs(state.zoom - this.lastCompactSyncedZoom) > 0.01
        ) {
          this.lastCompactSyncedZoom = state.zoom;
          this.syncViewportAndEdges();
        }
        this.statusBar?.setViewport(state.zoom, isCompact);
        this.scheduleHostStateSnapshot();
      },
      () => this.clearSelection(),
      (worldRect, additive) => this.selectByMarquee(worldRect, additive)
    );
    this.lastCompactLod = this.viewport.isCompactLod();
    const initialVp = this.viewport.getState();
    this.lastZoom = initialVp.zoom;
    this.lastCompactSyncedZoom = initialVp.zoom;
    this.lastPanX = initialVp.x;
    this.lastPanY = initialVp.y;

    this.edgeRefsPopover = new EdgeRefsPopover({
      onSelectOccurrence: (edge, occ) => this.selectEdgeOccurrence(edge, occ)
    });

    this.canvasControls = new CanvasControls(this.viewport.rootEl, {
      onFitAll: () => this.viewport.fitAll(),
      onAutoLayout: () => void this.runAutoLayout(),
      onJumpNode: (uri) => this.focusCard(uri),
      onSaveCanvas: () => this.saveCanvas(),
      onLoadCanvas: () => this.loadCanvas(),
      onClearView: () => this.clearView()
    });

    this.edgesLayer = new EdgesSvgLayer(
      this.viewport.worldEl,
      () => this.viewport.getState().zoom,
      (edgeId, manualOffset) => this.handleEdgeOffsetChange(edgeId, manualOffset),
      () => {
        const vp = this.viewport.getState();
        return (this.viewport.rootEl.clientHeight - vp.y) / Math.max(0.05, vp.zoom);
      },
      (edge, anchorRect) => {
        if (!this.groupRefsEnabled) return;
        this.edgeRefsPopover.show(edge, anchorRect);
      }
    );
    this.edgesLayer.setZoom(this.viewport.getState().zoom);

    this.refsPanel = new ReferencesPanel(rootEl, {
      onOpenMatch: (match) => this.openReferenceMatch(match),
      onOpenAll: (matches) => matches.forEach((m) => this.openReferenceMatch(m)),
      onResize: () => {
        this.viewport.renderMinimap();
        this.edgesLayer.scheduleRender();
      }
    });

    this.statusBar = new StatusBar(rootEl, {
      onSetZoomScale: (nextScale) => this.viewport.setScaleCentered(nextScale)
    });
    const vp = this.viewport.getState();
    this.statusBar.setViewport(vp.zoom, this.viewport.isCompactLod());
    this.statusBar.setEdgeStyle(this.edgesLayer.getEdgeStyle());
    this.statusBar.setCounts(this.cards.size, this.edges.length);

    this.variableTooltip = new VariableTooltip(this.viewport.rootEl, {
      inspect: (uri, line, col) =>
        this.bridge.call<VariableInspectionDto | null>("symbol/inspectVariable", {
          uri,
          line,
          character: col
        }),
      onJumpToDecl: (uri, line1) => this.openAndHighlightLine(uri, line1),
      onOpenType: (uri) => this.openObjectByName(uri),
      onFindRefs: (uri, line0, col0, labelHint) => this.findReferences(uri, line0, col0, labelHint)
    });
    this.viewport.rootEl.addEventListener("wheel", () => this.variableTooltip.hide(), { passive: true });

    this.bindHostNotifications();
    this.bindKeyboardShortcuts();

    if (this.bridge.mode === "browser") {
      this.installBrowserTestHooks();
      void this.bootBrowserDemo();
    } else {
      this.bridge.notifyHost("host/ready");
    }
  }

  private async bootBrowserDemo(): Promise<void> {
    const res = await this.bridge.call<LoadWorkspaceResultDto>("workspace/load", { path: "mock" });
    this.applyWorkspaceSummary(res);
    await this.expandObject("MAIN", 2);
    this.statusBar.setStatus("Browser preview mode (mock TwinCAT project loaded)");
  }

  private bindHostNotifications(): void {
    this.bridge.onNotification((method, rawParams) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      switch (method) {
        case "host/setTheme": {
          const css = String(params.themeClass ?? "theme-dark");
          document.body.dataset.hostTheme = css === "theme-light" ? "theme-light" : "theme-dark";
          document.body.className = "theme-dark";
          break;
        }
        case "host/workspaceLoaded": {
          this.applyWorkspaceSummary(rawParams as LoadWorkspaceResultDto);
          break;
        }
        case "host/workspaceRefreshed": {
          void this.handleWorkspaceRefreshed(
            rawParams as {
              summary?: LoadWorkspaceResultDto;
              objectsUpdated?: ObjectsUpdatedNotificationDto | null;
              gitStatuses?: Record<string, string>;
            }
          );
          break;
        }
        case "host/workspaceCleared": {
          this.clearView();
          this.workspaceObjects = [];
          this.toolbar.setWorkspaceObjects([]);
          this.toolbar.setSelectedObjectName("");
          this.dirtyFiles.clear();
          this.dirtyObjectIds.clear();
          this.statusBar.setWorkspace(null, null);
          this.statusBar.setStatus("Solution closed.");
          break;
        }
        case "host/openOutline": {
          const outline = rawParams as OutlineSymbolDto | OutlineFileDto;
          const card = this.upsertCard(outline, { focus: true });
          this.statusBar.setStatus(`Visualized: ${card.title}`);
          break;
        }
        case "host/restoreCanvas": {
          void this.restoreCanvasPayload(rawParams).catch((err) => {
            this.suppressSnapshots = false;
            this.bridge.notifyHost("host/restoreComplete");
            this.statusBar.setStatus(`Restore failed: ${errorMessage(err)}`);
          });
          break;
        }
        case "host/beginRestore": {
          this.suppressSnapshots = true;
          this.cancelScheduledHostStateSnapshot();
          break;
        }
        case "host/status": {
          this.statusBar.setStatus(String(params.text ?? ""));
          break;
        }
        case "host/dirtyStateChanged": {
          this.handleDirtyStateChanged(rawParams as DirtyStateChangedNotificationDto);
          break;
        }
        case "workspace/objectsUpdated": {
          void this.handleObjectsUpdated(rawParams as ObjectsUpdatedNotificationDto);
          break;
        }
      }
    });
  }

  private bindKeyboardShortcuts(): void {
    // Capture Ctrl+S (Save Canvas JSON v2) and Ctrl+Shift+S (save dirty TwinCAT PLC docs)
    window.addEventListener(
      "keydown",
      (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            if (this.bridge.mode === "browser") {
              this.statusBar.setStatus("Browser preview mode: Ctrl+Shift+S saves TwinCAT PLC docs in IDE.");
              return;
            }
            this.bridge.notifyHost("host/saveAllDocuments");
          } else {
            this.saveCanvas();
          }
          return;
        }
      },
      { capture: true }
    );

    window.addEventListener("keydown", (e) => {
      if (e.key === "F12" && this.selectedUri) {
        const card = this.cards.get(this.selectedUri.toLowerCase());
        const ident = card?.getLastSelectedIdent();
        if (card && ident) {
          e.preventDefault();
          void this.navigateIdentifier(card.uri, ident.line, ident.col, ident.text);
        }
      } else if (e.key === "Escape") {
        this.variableTooltip.hide();
        this.edgeRefsPopover.hide();
        this.clearSelection();
      } else if (e.key === "Delete" && this.selectedUris.size > 0) {
        const active = document.activeElement as HTMLElement | null;
        if (
          active &&
          (active.tagName === "INPUT" ||
            active.tagName === "TEXTAREA" ||
            active.tagName === "SELECT" ||
            active.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        this.closeSelectedCards();
      }
    });
  }

  private applyWorkspaceSummary(summary: LoadWorkspaceResultDto): void {
    this.workspaceObjects = [...(summary.objects ?? [])];
    this.toolbar.setWorkspaceObjects(this.workspaceObjects);
    this.statusBar.setWorkspace(summary.workspaceName, summary.workspacePath);
    if (summary.rootCount === 0) {
      this.statusBar.setStatus("No TwinCAT (.TcPOU/.TcDUT/.TcGVL/.TcIO) files found.");
    } else if (summary.gitChangedCount > 0) {
      this.statusBar.setStatus(
        `Indexed ${summary.rootCount} TwinCAT object(s) (${summary.gitChangedCount} changed in Git).`
      );
    } else {
      this.statusBar.setStatus(`Indexed ${summary.rootCount} TwinCAT object(s).`);
    }
  }

  private async handlePickWorkspace(): Promise<void> {
    if (this.bridge.mode === "browser") {
      await this.bootBrowserDemo();
      return;
    }
    this.bridge.notifyHost("host/pickWorkspace");
  }

  private async openProjectOverview(): Promise<void> {
    try {
      const overview = await this.bridge.call<OutlineFileDto | null>("workspace/getOverview");
      if (!overview) {
        this.statusBar.setStatus("Load a TwinCAT solution or project first.");
        return;
      }
      this.upsertCard(overview, { focus: true });
      this.statusBar.setStatus(`Opened overview: ${overview.displayText}`);
    } catch (err) {
      this.statusBar.setStatus(`Overview failed: ${errorMessage(err)}`);
    }
  }

  private async openObjectByName(uriOrName: string): Promise<void> {
    if (!uriOrName) return;
    const key = uriOrName.toLowerCase();
    const existing =
      this.cards.get(key) ??
      Array.from(this.cards.values()).find((c) => c.title.toLowerCase() === key);
    if (existing) {
      this.focusCard(existing.uri);
      return;
    }

    try {
      const outline = await this.bridge.call<OutlineSymbolDto | null>("symbol/getOutline", {
        uriOrName
      });
      if (!outline) {
        this.statusBar.setStatus(`Object '${uriOrName}' not found in workspace.`);
        return;
      }
      this.upsertCard(outline, { focus: true });
      this.statusBar.setStatus(`Visualized: ${outline.displayText}`);
    } catch (err) {
      this.statusBar.setStatus(`Open failed: ${errorMessage(err)}`);
    }
  }

  private async expandObject(uriOrName: string, depth: 1 | 2): Promise<void> {
    const target = uriOrName || this.getSelectedSymbolCard()?.title || "MAIN";
    try {
      const graph = await this.bridge.call<AutoExpandGraphDto | null>("graph/autoExpand", {
        uriOrName: target,
        depth
      });
      if (!graph || graph.nodes.length === 0) {
        this.statusBar.setStatus(`Object '${target}' not found in workspace.`);
        return;
      }

      const rootNode = graph.nodes.find((n) => n.uri.toLowerCase() === graph.rootUri.toLowerCase()) ?? graph.nodes[0];
      this.upsertCard(rootNode, { focus: false });

      const parentMap = new Map<string, string>();
      for (const e of graph.edges) {
        const k = e.targetUri.toLowerCase();
        if (!parentMap.has(k)) parentMap.set(k, e.sourceUri);
      }

      for (const node of graph.nodes) {
        if (node.uri.toLowerCase() === rootNode.uri.toLowerCase()) continue;
        const pUri = parentMap.get(node.uri.toLowerCase()) ?? rootNode.uri;
        this.upsertCard(node, { nearUri: pUri, direction: "right", focus: false });
      }

      for (const e of graph.edges) {
        this.upsertEdge({
          id: `${e.sourceUri}->${e.targetUri}`,
          sourceUri: e.sourceUri,
          targetUri: e.targetUri,
          label: e.label,
          edgeKind: normalizeEdgeKind(e.edgeKind),
          anchorLine: e.anchorRange?.[0]?.line,
          occurrences: e.occurrences
        });
      }

      this.selectCard(rootNode.uri);
      this.syncViewportAndEdges();
      this.viewport.fitAll();
      this.statusBar.setStatus(
        `Expanded '${target}' (${depth}L): ${graph.nodes.length} node(s), ${graph.edges.length} edge(s).`
      );
    } catch (err) {
      this.statusBar.setStatus(`Expand failed: ${errorMessage(err)}`);
    }
  }

  private async navigateIdentifier(
    sourceUri: string,
    line: number,
    col: number,
    identText?: string
  ): Promise<void> {
    try {
      const res = await this.bridge.call<ResolveDefinitionResultDto>("symbol/resolveDefinition", {
        uri: sourceUri,
        line,
        character: col
      });
      if (res.status === "cancelled") return;
      if (res.status !== "ok" || res.outlines.length === 0) {
        this.statusBar.setStatus("Definition not found at cursor position.");
        return;
      }

      const trimmedIdent = identText?.trim() || "";
      const identLower = trimmedIdent.toLowerCase();
      for (const target of res.outlines) {
        const targetCard = this.upsertCard(target, { nearUri: sourceUri, direction: "right", focus: true });
        if (target.uri.toLowerCase() !== sourceUri.toLowerCase()) {
          const meta = await this.resolvePairLinkMeta(sourceUri, target.uri);
          const edgeKind = meta.edgeKind ?? "call";
          const isInheritance = edgeKind === "extends" || edgeKind === "implements";
          const onLine = meta.occurrences?.filter((o) => o.anchorLine === line) ?? [];
          const exactOcc =
            (identLower
              ? onLine.find((o) => o.label.toLowerCase() === identLower) ??
                onLine.find((o) => o.label.toLowerCase().endsWith(`.${identLower}`)) ??
                onLine.find((o) => o.label.toLowerCase().includes(`.${identLower}.`))
              : undefined) ?? onLine[0];
          const label = isInheritance
            ? (meta.label ?? target.displayText)
            : (exactOcc?.label || trimmedIdent || meta.label || target.displayText);
          const anchorLine = isInheritance ? (meta.anchorLine ?? line) : line;

          this.upsertEdge({
            id: `${sourceUri}->${target.uri}`,
            sourceUri,
            targetUri: target.uri,
            label,
            edgeKind,
            anchorLine,
            occurrences: meta.occurrences,
            explicitAnchor: !isInheritance
          });

          if (target.kind === "GVL") {
            try {
              const info = await this.bridge.call<VariableInspectionDto | null>(
                "symbol/inspectVariable",
                { uri: sourceUri, line, character: col }
              );
              if (
                info?.declaredIn?.uri &&
                info.declaredIn.uri.toLowerCase() === target.uri.toLowerCase() &&
                info.declaredIn.line > 0
              ) {
                const defLine = info.declaredIn.line;
                requestAnimationFrame(() => targetCard.highlightLine(defLine, { smooth: true }));
              }
            } catch {
              // Best-effort target declaration highlight
            }
          }
        }
      }
      this.syncViewportAndEdges();
    } catch (err) {
      this.statusBar.setStatus(`Resolve failed: ${errorMessage(err)}`);
    }
  }

  private async resolvePairLinkMeta(
    sourceUri: string,
    targetUri: string
  ): Promise<{
    anchorLine?: number;
    edgeKind?: EdgeKind;
    label?: string;
    occurrences?: EdgeOccurrenceDto[];
  }> {
    const srcCard = this.cards.get(sourceUri.toLowerCase());
    const dstCard = this.cards.get(targetUri.toLowerCase());
    if (srcCard?.kindType !== "symbol" || dstCard?.kindType !== "symbol") {
      return {};
    }
    try {
      const links = await this.bridge.call<OpenWindowLinkDto[]>("graph/linkOpenWindows", {
        openUris: [sourceUri, targetUri],
        focusUri: sourceUri,
        mode: "outgoing"
      });
      const srcLower = sourceUri.toLowerCase();
      const dstLower = targetUri.toLowerCase();
      const match = links.find(
        (l) => l.sourceUri.toLowerCase() === srcLower && l.targetUri.toLowerCase() === dstLower
      );
      if (!match) return {};
      const edgeKind: EdgeKind =
        match.edgeKind === "gvlWrite" || match.edgeKind === "extends" || match.edgeKind === "implements"
          ? match.edgeKind
          : "call";
      return {
        anchorLine: match.anchorRange?.[0]?.line,
        edgeKind,
        label: match.label,
        occurrences: match.occurrences
      };
    } catch {
      return {};
    }
  }

  private async openMemberUri(sourceUri: string, memberUri: string): Promise<void> {
    const existing = this.cards.get(memberUri.toLowerCase());
    if (existing) {
      if (existing.uri.toLowerCase() !== sourceUri.toLowerCase()) {
        const srcLower = sourceUri.toLowerCase();
        const dstLower = existing.uri.toLowerCase();
        const existingEdge = this.edges.find(
          (e) => e.sourceUri.toLowerCase() === srcLower && e.targetUri.toLowerCase() === dstLower
        );
        const needsMetaRefresh =
          !existingEdge ||
          existingEdge.anchorLine === undefined ||
          !existingEdge.occurrences ||
          existingEdge.edgeKind === "call" ||
          !existingEdge.label ||
          existingEdge.label.toLowerCase() === existing.title.toLowerCase();
        if (needsMetaRefresh) {
          const meta = await this.resolvePairLinkMeta(sourceUri, existing.uri);
          if (existingEdge) {
            if (meta.occurrences) {
              existingEdge.occurrences = meta.occurrences;
            }
            if (typeof meta.anchorLine === "number" && existingEdge.anchorLine === undefined) {
              existingEdge.anchorLine = meta.anchorLine;
            }
            if (
              meta.edgeKind &&
              edgeKindPriority(meta.edgeKind) > edgeKindPriority(existingEdge.edgeKind)
            ) {
              existingEdge.edgeKind = meta.edgeKind;
              if (meta.edgeKind === "extends" || meta.edgeKind === "implements") {
                if (typeof meta.anchorLine === "number") existingEdge.anchorLine = meta.anchorLine;
                if (meta.label) existingEdge.label = meta.label;
                existingEdge.explicitAnchor = false;
              } else if (!existingEdge.explicitAnchor) {
                if (typeof meta.anchorLine === "number") existingEdge.anchorLine = meta.anchorLine;
                if (meta.label) existingEdge.label = meta.label;
              }
            } else if (
              !existingEdge.explicitAnchor &&
              meta.label &&
              (!existingEdge.label ||
                existingEdge.label.toLowerCase() === existing.title.toLowerCase())
            ) {
              existingEdge.label = meta.label;
            }
          } else {
            this.upsertEdge({
              id: `${sourceUri}->${existing.uri}`,
              sourceUri,
              targetUri: existing.uri,
              label: meta.label ?? existing.title,
              edgeKind: meta.edgeKind ?? "call",
              anchorLine: meta.anchorLine,
              occurrences: meta.occurrences
            });
          }
          this.syncViewportAndEdges();
        }
      }
      this.focusCard(existing.uri);
      return;
    }
    try {
      const res = await this.bridge.call<ResolveDefinitionResultDto>("symbol/resolveDefinition", {
        uri: memberUri,
        line: 0,
        character: 0,
        endLine: 0,
        endChar: 0
      });
      if (res.status === "ok" && res.outlines.length > 0) {
        for (const target of res.outlines) {
          this.upsertCard(target, { nearUri: sourceUri, direction: "right", focus: true });
          if (target.uri.toLowerCase() !== sourceUri.toLowerCase()) {
            const meta = await this.resolvePairLinkMeta(sourceUri, target.uri);
            this.upsertEdge({
              id: `${sourceUri}->${target.uri}`,
              sourceUri,
              targetUri: target.uri,
              label: meta.label ?? target.displayText,
              edgeKind: meta.edgeKind ?? "call",
              anchorLine: meta.anchorLine,
              occurrences: meta.occurrences
            });
          }
        }
        this.syncViewportAndEdges();
      }
    } catch (err) {
      this.statusBar.setStatus(`Open member failed: ${errorMessage(err)}`);
    }
  }

  private async openGvlAccess(info: GvlAccessClickInfo): Promise<void> {
    const srcCard = this.cards.get(info.sourceUri.toLowerCase());
    let targetCard = this.cards.get(info.targetUri.toLowerCase());
    const wasOpen = Boolean(targetCard);

    if (!targetCard) {
      try {
        let outline = await this.bridge.call<OutlineSymbolDto | null>("symbol/getOutline", {
          uriOrName: info.targetUri
        });
        if (!outline) {
          const resolved = await this.bridge.call<ResolveDefinitionResultDto>(
            "symbol/resolveDefinition",
            { uri: info.targetUri, line: 0, character: 0, endLine: 0, endChar: 0 }
          );
          if (resolved.status === "ok" && resolved.outlines.length > 0) {
            outline = resolved.outlines[0];
          }
        }
        if (!outline) {
          this.statusBar.setStatus(`GVL '${info.qualifiedVar}' not found in workspace.`);
          return;
        }
        targetCard = this.upsertCard(outline, {
          nearUri: info.sourceUri,
          direction: "right",
          focus: false
        });
      } catch (err) {
        this.statusBar.setStatus(`Open GVL failed: ${errorMessage(err)}`);
        return;
      }
    }

    this.selectCard(targetCard.uri);
    if (!wasOpen || !this.isCardInViewport(targetCard)) {
      this.viewport.focusRect({
        x: targetCard.x,
        y: targetCard.y,
        width: targetCard.width,
        height: targetCard.getActualHeight()
      });
    }

    if (typeof info.definitionLine === "number" && info.definitionLine >= 0) {
      const defLine1 = info.definitionLine + 1;
      const dst = targetCard;
      requestAnimationFrame(() => dst.highlightLine(defLine1, { smooth: true }));
    }

    if (srcCard && targetCard.uri.toLowerCase() !== info.sourceUri.toLowerCase()) {
      const meta = await this.resolvePairLinkMeta(info.sourceUri, targetCard.uri);
      const qLower = info.qualifiedVar.toLowerCase();
      const occs = meta.occurrences ?? [];
      const matchVar = (label: string): boolean => {
        const l = label.toLowerCase();
        return l === qLower || l.startsWith(`${qLower}.`);
      };
      const matchedOcc =
        (typeof info.usageLine === "number"
          ? occs.find((o) => o.anchorLine === info.usageLine && matchVar(o.label)) ??
            occs.find((o) => o.anchorLine === info.usageLine)
          : undefined) ?? occs.find((o) => matchVar(o.label));
      const anchorLine =
        typeof info.usageLine === "number"
          ? info.usageLine
          : (matchedOcc?.anchorLine ?? meta.anchorLine);
      const label = matchedOcc?.label || info.qualifiedVar || meta.label || targetCard.title;
      const edgeKind: EdgeKind =
        meta.edgeKind === "gvlWrite" || info.isWrite ? "gvlWrite" : (meta.edgeKind ?? "call");

      this.upsertEdge({
        id: `${info.sourceUri}->${targetCard.uri}`,
        sourceUri: info.sourceUri,
        targetUri: targetCard.uri,
        label,
        edgeKind,
        anchorLine,
        occurrences: meta.occurrences,
        explicitAnchor: true
      });

      this.syncViewportAndEdges();
      if (typeof anchorLine === "number" && anchorLine >= 0) {
        const line1 = anchorLine + 1;
        requestAnimationFrame(() => srcCard.highlightLine(line1, { smooth: true }));
      }
    }
  }

  private isCardInViewport(card: CodeCard): boolean {
    const vp = this.viewport.getState();
    const vpW = this.viewport.rootEl.clientWidth;
    const vpH = this.viewport.rootEl.clientHeight;
    if (vpW <= 0 || vpH <= 0) return true;
    const left = card.x * vp.zoom + vp.x;
    const top = card.y * vp.zoom + vp.y;
    const right = left + card.width * vp.zoom;
    const bottom = top + card.getActualHeight() * vp.zoom;
    return left >= 0 && top >= 48 && right <= vpW && bottom <= vpH;
  }

  private async openParent(uri: string): Promise<void> {
    try {
      const res = await this.bridge.call<ResolveParentResultDto>("symbol/resolveParent", { uri });
      if (!res) return;
      const outline = res.outline;
      this.upsertCard(outline, { nearUri: uri, direction: "left", focus: true });
      const meta =
        outline.CLASS_TYPE === "Symbol" ? await this.resolvePairLinkMeta(outline.uri, uri) : {};
      this.upsertEdge({
        id: `${outline.uri}->${uri}`,
        sourceUri: outline.uri,
        targetUri: uri,
        label: meta.label ?? "contains",
        edgeKind: meta.edgeKind ?? "call",
        anchorLine: meta.anchorLine,
        occurrences: meta.occurrences
      });
      this.syncViewportAndEdges();
    } catch (err) {
      this.statusBar.setStatus(`Open parent failed: ${errorMessage(err)}`);
    }
  }

  private async linkOpenWindows(
    focusUri: string | null,
    mode: "both" | "outgoing" | "incoming"
  ): Promise<void> {
    const useSelection =
      this.selectedUris.size >= 2 &&
      (focusUri === null || this.selectedUris.has(focusUri.toLowerCase()));

    const openUris = Array.from(this.cards.values())
      .filter((c) => c.kindType === "symbol" && (!useSelection || this.selectedUris.has(c.uri.toLowerCase())))
      .map((c) => c.uri);

    if (openUris.length < 2) {
      this.statusBar.setStatus(
        useSelection ? "Select at least 2 PLC symbol cards to link." : "Open at least 2 PLC cards to link."
      );
      return;
    }

    try {
      const links = await this.bridge.call<OpenWindowLinkDto[]>("graph/linkOpenWindows", {
        openUris,
        focusUri,
        mode
      });

      const subset = useSelection ? new Set(openUris.map((u) => u.toLowerCase())) : null;
      if (subset) {
        this.removeEdgesMatching((e, s, t) => Boolean(e.extra) && subset.has(s) && subset.has(t));
      } else {
        this.removeExtraLinksForRefresh(focusUri);
      }

      let linkedCount = 0;
      for (const l of links) {
        if (
          subset &&
          (!subset.has(l.sourceUri.toLowerCase()) || !subset.has(l.targetUri.toLowerCase()))
        ) {
          continue;
        }
        linkedCount++;
        const existingPrimary = this.edges.find(
          (e) =>
            !e.extra &&
            e.sourceUri.toLowerCase() === l.sourceUri.toLowerCase() &&
            e.targetUri.toLowerCase() === l.targetUri.toLowerCase()
        );
        if (existingPrimary) {
          if (l.occurrences) {
            existingPrimary.occurrences = l.occurrences;
          }
          if (existingPrimary.anchorLine === undefined && l.anchorRange?.[0]?.line !== undefined) {
            existingPrimary.anchorLine = l.anchorRange[0].line;
          }
          const resolvedKind: EdgeKind =
            l.edgeKind === "gvlWrite" || l.edgeKind === "extends" || l.edgeKind === "implements"
              ? l.edgeKind
              : "call";
          const targetTitleLower = (
            this.cards.get(l.targetUri.toLowerCase())?.title ?? ""
          ).toLowerCase();
          if (edgeKindPriority(resolvedKind) > edgeKindPriority(existingPrimary.edgeKind)) {
            existingPrimary.edgeKind = resolvedKind;
            const isInheritance = resolvedKind === "extends" || resolvedKind === "implements";
            if (isInheritance || !existingPrimary.explicitAnchor) {
              if (l.label) existingPrimary.label = l.label;
              if (l.anchorRange?.[0]?.line !== undefined) {
                existingPrimary.anchorLine = l.anchorRange[0].line;
              }
              if (isInheritance) {
                existingPrimary.explicitAnchor = false;
              }
            }
          } else if (
            !existingPrimary.explicitAnchor &&
            l.label &&
            (!existingPrimary.label ||
              (targetTitleLower !== "" && existingPrimary.label.toLowerCase() === targetTitleLower))
          ) {
            existingPrimary.label = l.label;
          }
          continue;
        }
        const kind: EdgeKind =
          l.edgeKind === "gvlWrite" || l.edgeKind === "extends" || l.edgeKind === "implements"
            ? l.edgeKind
            : l.direction === "incoming"
              ? "incoming"
              : "outgoing";
        this.upsertEdge({
          id: `extra:${l.sourceUri}->${l.targetUri}`,
          sourceUri: l.sourceUri,
          targetUri: l.targetUri,
          label: l.label,
          edgeKind: kind,
          anchorLine: l.anchorRange?.[0]?.line,
          occurrences: l.occurrences,
          extra: true
        });
      }

      this.syncViewportAndEdges();
      this.statusBar.setStatus(
        `Linked ${linkedCount} connection(s) across ${openUris.length} ${useSelection ? "selected" : "open"} card(s) [${mode}].`
      );
    } catch (err) {
      this.statusBar.setStatus(`Link open failed: ${errorMessage(err)}`);
    }
  }

  private removeEdgesMatching(
    predicate: (edge: CanvasEdgeModel, srcLower: string, dstLower: string) => boolean
  ): number {
    let removed = 0;
    for (let i = this.edges.length - 1; i >= 0; i--) {
      const e = this.edges[i];
      if (predicate(e, e.sourceUri.toLowerCase(), e.targetUri.toLowerCase())) {
        this.edges.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  private removeExtraLinksForRefresh(focusUri: string | null): void {
    const focusLower = focusUri?.toLowerCase() ?? null;
    this.removeEdgesMatching(
      (e, s, t) => Boolean(e.extra) && (focusLower === null || s === focusLower || t === focusLower)
    );
  }

  private clearLinks(focusUri: string | null = null): void {
    this.edgeRefsPopover.hide();

    const useMultiSelection =
      this.selectedUris.size >= 2 &&
      (focusUri === null || this.selectedUris.has(focusUri.toLowerCase()));

    let singleTargetKey: string | null = null;
    if (!useMultiSelection) {
      if (focusUri !== null) {
        singleTargetKey = focusUri.toLowerCase();
      } else if (this.selectedUris.size === 1) {
        singleTargetKey = Array.from(this.selectedUris)[0] ?? null;
      }
    }

    const removed = this.removeEdgesMatching((e, srcLower, dstLower) => {
      if (useMultiSelection) {
        return this.selectedUris.has(srcLower) && this.selectedUris.has(dstLower);
      }
      if (singleTargetKey !== null) {
        return srcLower === singleTargetKey || dstLower === singleTargetKey;
      }
      return Boolean(e.extra);
    });

    this.syncViewportAndEdges();
    if (useMultiSelection) {
      this.statusBar.setStatus(
        `Cleared ${removed} link(s) between ${this.selectedUris.size} selected card(s).`
      );
    } else if (singleTargetKey !== null) {
      const targetTitle = this.cards.get(singleTargetKey)?.title ?? "selected card";
      this.statusBar.setStatus(`Cleared ${removed} link(s) connected to '${targetTitle}'.`);
    } else {
      this.statusBar.setStatus(`Cleared ${removed} extra link(s).`);
    }
  }

  private triggerFindReferencesFromSelection(): void {
    if (this.selectedUris.size === 0) {
      this.statusBar.setStatus("Select a PLC card or symbol first.");
      return;
    }
    const card = this.getSelectedSymbolCard();
    if (!card) {
      this.statusBar.setStatus("Select a PLC symbol card first.");
      return;
    }
    const ident = card.getLastSelectedIdent();
    void this.findReferences(card.uri, ident?.line ?? -1, ident?.col ?? -1, ident?.text);
  }

  private async findReferences(
    uri: string,
    line = -1,
    character = -1,
    labelHint?: string
  ): Promise<void> {
    try {
      const matches = await this.bridge.call<ReferenceMatchDto[]>("symbol/findReferences", {
        uri,
        line,
        character
      });
      const label =
        labelHint?.trim() || this.cards.get(uri.toLowerCase())?.title || uri.split("/").at(-1) || uri;
      this.refsPanel.show(label, matches);
      this.statusBar.setStatus(`Found ${matches.length} reference(s) for ${label}.`);
    } catch (err) {
      this.statusBar.setStatus(`Find Refs failed: ${errorMessage(err)}`);
    }
  }

  private openReferenceMatch(match: ReferenceMatchDto): void {
    if (!match.callerOutline) return;
    const callerCard = this.upsertCard(match.callerOutline, {
      nearUri: match.targetUri,
      direction: "left",
      focus: true
    });

    if (this.cards.has(match.targetUri.toLowerCase()) && callerCard.uri.toLowerCase() !== match.targetUri.toLowerCase()) {
      const anchorLine = match.anchorRange?.[0]?.line ?? Math.max(0, match.line - 1);
      const srcLower = callerCard.uri.toLowerCase();
      const dstLower = match.targetUri.toLowerCase();
      const existing = this.edges.find(
        (e) => e.sourceUri.toLowerCase() === srcLower && e.targetUri.toLowerCase() === dstLower
      );
      if (existing) {
        existing.anchorLine = anchorLine;
        existing.label = `Line ${match.line}`;
        existing.explicitAnchor = true;
      } else {
        this.upsertEdge({
          id: `extra:ref:${callerCard.uri}->${match.targetUri}`,
          sourceUri: callerCard.uri,
          targetUri: match.targetUri,
          label: `Line ${match.line}`,
          edgeKind: "incoming",
          anchorLine,
          extra: true,
          explicitAnchor: true
        });
      }
      this.syncViewportAndEdges();
    }

    requestAnimationFrame(() => callerCard.highlightLine(match.line));
  }

  private async openAndHighlightLine(uri: string, line1Based: number): Promise<void> {
    await this.openObjectByName(uri);
    const card = this.cards.get(uri.toLowerCase());
    if (card) {
      requestAnimationFrame(() => card.highlightLine(line1Based));
    }
  }

  private applyGitStatusMap(statuses: Record<string, string> | undefined, inPlace: boolean): boolean {
    if (!statuses) return false;
    const statusMap = new Map<string, string>();
    for (const [k, v] of Object.entries(statuses)) {
      if (k && typeof v === "string") {
        statusMap.set(k.split("#")[0].toLowerCase(), v);
      }
    }

    let changed = false;
    for (const card of this.cards.values()) {
      if (card.kindType !== "symbol") continue;
      const baseUri = card.uri.split("#")[0].toLowerCase();
      const newGit = statusMap.get(baseUri);
      const currentSym = card.outline as OutlineSymbolDto;
      if (currentSym.gitStatus === newGit) continue;
      const updatedSym: OutlineSymbolDto = { ...currentSym, gitStatus: newGit };
      if (inPlace) {
        card.updateOutlineInPlace(updatedSym);
      } else {
        card.updateOutline(updatedSym);
      }
      changed = true;
    }
    return changed;
  }

  private async refreshWorkspace(): Promise<void> {
    if (this.bridge.mode === "browser") {
      await this.refreshGit();
      await this.refreshOpenOverviewCard();
      this.statusBar.setStatus("Refreshed mock workspace and Git status.");
      return;
    }
    this.statusBar.setStatus("Refreshing workspace...");
    this.bridge.notifyHost("host/refreshWorkspace");
  }

  private async handleWorkspaceRefreshed(payload: {
    summary?: LoadWorkspaceResultDto;
    objectsUpdated?: ObjectsUpdatedNotificationDto | null;
    gitStatuses?: Record<string, string>;
  }): Promise<void> {
    if (payload.summary) {
      this.workspaceObjects = [...(payload.summary.objects ?? [])];
      this.toolbar.setWorkspaceObjects(this.workspaceObjects);
      this.statusBar.setWorkspace(payload.summary.workspaceName, payload.summary.workspacePath);
    }

    if (payload.objectsUpdated) {
      await this.handleObjectsUpdated(payload.objectsUpdated);
      return;
    }

    if (payload.gitStatuses) {
      this.applyGitStatusMap(payload.gitStatuses, false);
    }
    await this.refreshOpenOverviewCard();
    const count = payload.summary?.rootCount ?? this.workspaceObjects.filter((o) => !o.parentQualifiedName).length;
    this.statusBar.setStatus(`Refreshed workspace (${count} object(s)).`);
  }

  private async refreshOpenOverviewCard(expectedSyncGen?: number): Promise<void> {
    const overviewCards = Array.from(this.cards.values()).filter((c) => c.kindType === "file");
    if (overviewCards.length === 0) return;

    try {
      const overview = await this.bridge.call<OutlineFileDto>("workspace/getOverview");
      if (expectedSyncGen !== undefined && expectedSyncGen !== this.syncGeneration) {
        return;
      }
      if (!overview) return;
      for (const card of overviewCards) {
        card.updateOutlineInPlace(overview);
      }
      this.syncViewportAndEdges();
    } catch {
      // Keep existing Overview card contents if refresh fails
    }
  }

  private async refreshGit(): Promise<void> {
    try {
      const statuses = await this.bridge.call<Record<string, string>>("git/refresh");
      this.applyGitStatusMap(statuses, false);
      this.statusBar.setStatus("Refreshed Git status.");
    } catch (err) {
      this.statusBar.setStatus(`Git refresh failed: ${errorMessage(err)}`);
    }
  }

  private toggleGlobalComments(): void {
    this.globalCommentsHidden = !this.globalCommentsHidden;
    for (const card of this.cards.values()) {
      card.setGlobalCommentsHidden(this.globalCommentsHidden);
    }
    this.syncViewportAndEdges();
  }

  private normalizePathKey(rawPath: string): string {
    return rawPath.replace(/\//g, "\\").toLowerCase();
  }

  private isCardDirty(card: CodeCard): boolean {
    if (this.dirtyObjectIds.has(card.uri.toLowerCase())) {
      return true;
    }
    if (card.physicalFilePath) {
      return this.dirtyFiles.has(this.normalizePathKey(card.physicalFilePath));
    }
    return false;
  }

  private syncAllCardDirtyIndicators(): void {
    for (const card of this.cards.values()) {
      card.setDirty(this.isCardDirty(card));
    }
  }

  private handleDirtyStateChanged(payload: DirtyStateChangedNotificationDto): void {
    const nextFiles = new Set<string>();
    for (const p of payload?.dirtyFiles ?? []) {
      if (p) nextFiles.add(this.normalizePathKey(p));
    }
    const nextIds = new Set<string>();
    for (const id of payload?.dirtyObjectIds ?? []) {
      if (id) nextIds.add(id.toLowerCase());
    }
    this.dirtyFiles = nextFiles;
    this.dirtyObjectIds = nextIds;
    this.syncAllCardDirtyIndicators();
  }

  private async handleObjectsUpdated(payload: ObjectsUpdatedNotificationDto): Promise<void> {
    const syncGen = ++this.syncGeneration;
    for (const removedUri of payload.removedUris ?? []) {
      this.closeCard(removedUri, false);
    }

    const updatedSourceUris = new Set<string>();
    for (const f of payload.changedFiles ?? []) {
      if (f) this.dirtyFiles.delete(this.normalizePathKey(f));
    }
    for (const u of payload.changedUris ?? []) {
      if (u) this.dirtyObjectIds.delete(u.toLowerCase());
    }

    let updatedOpenCount = 0;
    let pickerDirty = false;
    const removedSet = new Set((payload.removedUris ?? []).map((u) => u.toLowerCase()));
    if (removedSet.size > 0 && this.workspaceObjects.length > 0) {
      const prevLen = this.workspaceObjects.length;
      this.workspaceObjects = this.workspaceObjects.filter(
        (o) => !removedSet.has(o.uri.toLowerCase())
      );
      if (this.workspaceObjects.length !== prevLen) {
        pickerDirty = true;
      }
    }

    const objIndexByUri = new Map<string, number>();
    this.workspaceObjects.forEach((o, idx) => objIndexByUri.set(o.uri.toLowerCase(), idx));

    for (const outline of payload.outlines ?? []) {
      const key = outline.uri.toLowerCase();
      this.dirtyObjectIds.delete(key);
      if (outline.physicalFilePath) {
        this.dirtyFiles.delete(this.normalizePathKey(outline.physicalFilePath));
      }
      const card = this.cards.get(key);
      if (card) {
        card.updateOutlineInPlace(outline);
        card.setDirty(false);
        updatedSourceUris.add(key);
        updatedOpenCount++;
      }

      const existingIdx = objIndexByUri.get(key);
      const qName = outline.displayText;
      const dotIdx = outline.uri.includes("#") ? qName.lastIndexOf(".") : -1;
      const parentQualifiedName = dotIdx > 0 ? qName.slice(0, dotIdx) : undefined;
      const shortName = dotIdx > 0 ? qName.slice(dotIdx + 1) : qName;
      const summaryEntry: WorkspaceObjectSummaryDto = {
        name: shortName,
        qualifiedName: qName,
        kind: outline.kind,
        uri: outline.uri,
        filePath: outline.physicalFilePath,
        gitStatus: outline.gitStatus,
        ...(parentQualifiedName ? { parentQualifiedName } : {})
      };
      if (existingIdx !== undefined) {
        const prev = this.workspaceObjects[existingIdx];
        if (
          prev.qualifiedName !== summaryEntry.qualifiedName ||
          prev.kind !== summaryEntry.kind ||
          prev.gitStatus !== summaryEntry.gitStatus
        ) {
          this.workspaceObjects[existingIdx] = {
            ...prev,
            ...summaryEntry,
            parentQualifiedName: prev.parentQualifiedName ?? summaryEntry.parentQualifiedName
          };
          pickerDirty = true;
        }
      } else {
        objIndexByUri.set(key, this.workspaceObjects.length);
        this.workspaceObjects.push(summaryEntry);
        pickerDirty = true;
      }
    }

    if (payload.gitStatuses && Object.keys(payload.gitStatuses).length > 0) {
      if (this.applyGitStatusMap(payload.gitStatuses, true)) {
        updatedOpenCount++;
      }
    }

    if (pickerDirty) {
      this.toolbar.setWorkspaceObjects(this.workspaceObjects);
    }

    this.syncAllCardDirtyIndicators();

    if (updatedOpenCount > 0 || (payload.removedUris?.length ?? 0) > 0) {
      this.syncViewportAndEdges();
    }

    const hasWorkspaceDiff =
      (payload.changedUris?.length ?? 0) > 0 ||
      (payload.removedUris?.length ?? 0) > 0 ||
      (payload.outlines?.length ?? 0) > 0;
    if (hasWorkspaceDiff) {
      await this.refreshOpenOverviewCard(syncGen);
      if (syncGen !== this.syncGeneration) {
        return;
      }
    }

    // Update edgeKind/label/anchorLine for edges originating from updated cards without touching
    // card geometry, scroll offsets, manual edge offsets, or camera viewport.
    if (updatedSourceUris.size > 0 && this.edges.length > 0) {
      const openSymbolUris = Array.from(this.cards.values())
        .filter((c) => c.kindType === "symbol")
        .map((c) => c.uri);

      if (openSymbolUris.length >= 2) {
        try {
          const freshLinks = await this.bridge.call<OpenWindowLinkDto[]>("graph/linkOpenWindows", {
            openUris: openSymbolUris,
            focusUri: null,
            mode: "outgoing"
          });
          if (syncGen !== this.syncGeneration) {
            return;
          }
          const linkByPair = new Map<string, OpenWindowLinkDto>();
          for (const l of freshLinks) {
            linkByPair.set(`${l.sourceUri.toLowerCase()}->${l.targetUri.toLowerCase()}`, l);
          }
          for (let i = this.edges.length - 1; i >= 0; i--) {
            const edge = this.edges[i];
            const srcKey = edge.sourceUri.toLowerCase();
            if (!updatedSourceUris.has(srcKey)) continue;
            const pairKey = `${srcKey}->${edge.targetUri.toLowerCase()}`;
            const fresh = linkByPair.get(pairKey);
            if (!fresh) {
              if (!edge.extra) {
                this.edges.splice(i, 1);
              }
              continue;
            }
            edge.occurrences = fresh.occurrences;
            const nextKind = normalizeEdgeKind(fresh.edgeKind);
            if (edge.edgeKind !== "incoming" && edge.edgeKind !== "outgoing") {
              edge.edgeKind = nextKind;
            } else if (nextKind === "gvlWrite" || nextKind === "extends" || nextKind === "implements") {
              edge.edgeKind = nextKind;
            }

            const isInheritance = edge.edgeKind === "extends" || edge.edgeKind === "implements";
            if (!isInheritance && fresh.occurrences && fresh.occurrences.length > 0) {
              const prevLabelLower = (edge.label ?? "").toLowerCase();
              const prevLine = edge.anchorLine ?? fresh.anchorRange?.[0]?.line ?? 0;
              const sameLabel = fresh.occurrences.filter(
                (o) => o.label.toLowerCase() === prevLabelLower
              );
              const pool = sameLabel.length > 0 ? sameLabel : fresh.occurrences;
              let best = pool[0];
              let bestDist = Math.abs(best.anchorLine - prevLine);
              for (const cand of pool.slice(1)) {
                const dist = Math.abs(cand.anchorLine - prevLine);
                if (dist < bestDist) {
                  best = cand;
                  bestDist = dist;
                }
              }
              edge.anchorLine = best.anchorLine;
              edge.label = best.label;
            } else {
              const nextLine = fresh.anchorRange?.[0]?.line;
              if (typeof nextLine === "number") {
                edge.anchorLine = nextLine;
              }
              if (fresh.label) {
                edge.label = fresh.label;
              }
            }
          }
          this.syncViewportAndEdges();
        } catch {
          // Keep existing edges if link refresh fails
        }
      }
    }

    const statusText =
      payload.summary?.trim() ||
      `Synced: ${payload.changedUris?.length ?? 0} changed, ${payload.removedUris?.length ?? 0} removed.`;
    this.statusBar.setStatus(statusText);
  }

  private installBrowserTestHooks(): void {
    const win = window as unknown as Record<string, unknown>;
    win.__tcVisualizerTest = {
      dirtyStateChanged: (payload: DirtyStateChangedNotificationDto) => {
        this.handleDirtyStateChanged(payload);
      },
      objectsUpdated: (payload: ObjectsUpdatedNotificationDto) => {
        return this.handleObjectsUpdated(payload);
      },
      setDirty: (nameOrUri: string, isDirty: boolean) => {
        const key = nameOrUri.toLowerCase();
        const card = Array.from(this.cards.values()).find(
          (c) => c.uri.toLowerCase() === key || c.title.toLowerCase() === key
        );
        if (!card) return false;
        const targetUri = card.uri.toLowerCase();
        if (isDirty) {
          this.dirtyObjectIds.add(targetUri);
        } else {
          this.dirtyObjectIds.delete(targetUri);
          if (card.physicalFilePath) {
            this.dirtyFiles.delete(this.normalizePathKey(card.physicalFilePath));
          }
        }
        this.syncAllCardDirtyIndicators();
        return true;
      },
      simulateSaveInsertLines: async (nameOrUri = "MAIN", lineCount = 3) => {
        const res = simulateMockSaveInsertLines(nameOrUri, lineCount);
        if (!res) return false;
        await this.handleObjectsUpdated({
          changedUris: [res.outline.uri],
          removedUris: [],
          outlines: [res.outline],
          gitStatuses: {},
          changedFiles: [res.outline.physicalFilePath],
          failedFiles: [],
          summary: `Synced: ${res.outline.displayText}`
        });
        return true;
      },
      clearView: () => this.clearView(),
      openObject: (name: string) => this.openObjectByName(name),
      setShowEdgeLabels: (show: boolean) => {
        this.edgesLayer.setShowEdgeLabels(show);
        const btn = this.toolbar.el.querySelector(
          'button[title="Show or hide labels on focused dependency edges"]'
        ) as HTMLButtonElement | null;
        if (btn) {
          btn.textContent = show ? "Labels: Shown" : "Labels: Hidden";
          btn.classList.toggle("is-active", !show);
          btn.setAttribute("aria-pressed", String(!show));
        }
      },
      setGroupRefs: (enabled: boolean) => {
        this.groupRefsEnabled = enabled;
        this.toolbar.setGroupRefs(enabled);
        this.edgesLayer.setGroupRefs(enabled);
        if (!enabled) this.edgeRefsPopover.hide();
        this.syncSecondaryRefDots();
      },
      setViewport: (next: { x?: number; y?: number; zoom?: number }) => {
        this.viewport.setState(next);
      },
      getMinimapState: () => this.viewport.getMinimapDebugState(),
      getState: () => ({
        viewport: this.viewport.getState(),
        showEdgeLabels: this.edgesLayer.getShowEdgeLabels(),
        groupRefs: this.groupRefsEnabled,
        cards: Array.from(this.cards.values()).map((c) => ({
          uri: c.uri,
          title: c.title,
          x: c.x,
          y: c.y,
          width: c.width,
          height: c.height,
          isDirty: c.getDirty(),
          showGvl: c.showGvl,
          scroll: c.getScrollPosition()
        })),
        edges: this.edges.map((e) => ({
          sourceUri: e.sourceUri,
          targetUri: e.targetUri,
          label: e.label,
          anchorLine: e.anchorLine,
          occurrenceCount: e.occurrences?.length ?? 0
        }))
      })
    };
  }

  private saveCanvas(): void {
    const doc = exportCanvasV2(
      this.viewport.getState(),
      this.edgesLayer.getEdgeStyle(),
      Array.from(this.cards.values()),
      this.edges,
      this.groupRefsEnabled
    );
    const json = JSON.stringify(doc, null, 2);

    if (this.bridge.mode === "browser") {
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "twincat-diagram-v2.json";
      a.click();
      URL.revokeObjectURL(url);
      this.statusBar.setStatus("Downloaded Canvas JSON v2.");
      return;
    }

    this.bridge.notifyHost("host/saveCanvas", { json });
  }

  private loadCanvas(): void {
    if (this.bridge.mode === "browser") {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        if (file.size > 32 * 1024 * 1024) {
          this.statusBar.setStatus("Canvas file exceeds 32 MB limit.");
          return;
        }
        const text = await file.text();
        try {
          await this.restoreCanvasPayload(JSON.parse(text));
        } catch {
          this.statusBar.setStatus("Invalid Canvas JSON v2 file.");
        }
      });
      input.click();
      return;
    }

    this.bridge.notifyHost("host/loadCanvas");
  }

  private cancelScheduledHostStateSnapshot(): void {
    if (this.snapshotTimer !== null) {
      window.clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
  }

  private scheduleHostStateSnapshot(): void {
    if (
      this.bridge.mode === "browser" ||
      this.suppressSnapshots ||
      this.dragSnapshot.length > 0 ||
      this.scrollInteractingUris.size > 0
    ) {
      return;
    }
    this.cancelScheduledHostStateSnapshot();
    this.snapshotTimer = window.setTimeout(() => {
      this.snapshotTimer = null;
      if (this.suppressSnapshots || this.dragSnapshot.length > 0 || this.scrollInteractingUris.size > 0) {
        return;
      }
      const doc = exportCanvasV2(
        this.viewport.getState(),
        this.edgesLayer.getEdgeStyle(),
        Array.from(this.cards.values()),
        this.edges,
        this.groupRefsEnabled
      );
      this.bridge.notifyHost("host/stateSnapshot", { json: JSON.stringify(doc) });
    }, 600);
  }

  private async restoreCanvasPayload(raw: unknown): Promise<void> {
    const sanitized = sanitizeCanvasV2(raw);
    if (!sanitized) {
      this.suppressSnapshots = false;
      this.bridge.notifyHost("host/restoreComplete");
      this.statusBar.setStatus("Invalid canvas file");
      return;
    }

    const gen = ++this.layoutGeneration;
    this.syncGeneration++;
    this.activeRestoreGen = gen;
    this.suppressSnapshots = true;
    this.cancelScheduledHostStateSnapshot();
    try {
      for (const uri of Array.from(this.cards.keys())) {
        this.closeCard(uri, false);
      }
      this.edges.length = 0;

      const edgeStyle = sanitized.edgeStyle;
      this.edgesLayer.setEdgeStyle(edgeStyle);
      this.toolbar.setEdgeStyle(edgeStyle);
      this.statusBar.setEdgeStyle(edgeStyle);

      this.groupRefsEnabled = sanitized.groupRefs === true;
      this.toolbar.setGroupRefs(this.groupRefsEnabled);
      this.edgesLayer.setGroupRefs(this.groupRefsEnabled);

      for (const n of sanitized.nodes) {
        if (n.kind === "file") {
          const ov = await this.bridge.call<OutlineFileDto | null>("workspace/getOverview");
          if (gen !== this.layoutGeneration) {
            return;
          }
          if (ov) {
            this.createCardAt(ov, n.x, n.y, n);
          }
        } else {
          const outline = await this.bridge.call<OutlineSymbolDto | null>("symbol/getOutline", {
            uriOrName: n.uri || n.qualifiedName
          });
          if (gen !== this.layoutGeneration) {
            return;
          }
          if (outline) {
            this.createCardAt(outline, n.x, n.y, n);
          }
        }
      }

      for (const e of sanitized.edges) {
        this.upsertEdge({
          id: `${e.extra ? "extra:" : ""}${e.sourceUri}->${e.targetUri}`,
          sourceUri: e.sourceUri,
          targetUri: e.targetUri,
          label: e.label,
          edgeKind: e.edgeKind,
          anchorLine: e.anchorLine,
          extra: e.extra,
          manualOffset: e.manualOffset,
          explicitAnchor: e.edgeKind !== "extends" && e.edgeKind !== "implements"
        });
      }

      this.viewport.setState(sanitized.viewport);
      this.lastCompactLod = this.viewport.isCompactLod();
      const restoredVp = this.viewport.getState();
      this.lastZoom = restoredVp.zoom;
      this.lastCompactSyncedZoom = restoredVp.zoom;
      this.lastPanX = restoredVp.x;
      this.lastPanY = restoredVp.y;
      this.edgesLayer.setZoom(this.lastZoom);
      this.syncViewportAndEdges();
      void this.hydrateEdgeOccurrences(gen);
      this.statusBar.setStatus(`Restored Canvas JSON v2 (${this.cards.size} node(s)).`);
    } finally {
      if (this.activeRestoreGen === gen || this.activeRestoreGen === 0) {
        if (this.activeRestoreGen === gen) {
          this.activeRestoreGen = 0;
        }
        this.suppressSnapshots = false;
        this.bridge.notifyHost("host/restoreComplete");
      }
    }
  }

  private upsertCard(
    outline: OutlineSymbolDto | OutlineFileDto,
    opts?: { nearUri?: string; direction?: "left" | "right"; focus?: boolean }
  ): CodeCard {
    const key = outline.uri.toLowerCase();
    const existing = this.cards.get(key);
    if (existing) {
      existing.updateOutline(outline);
      if (opts?.focus) this.focusCard(existing.uri);
      return existing;
    }

    const pos = this.findOpenPosition(
      opts?.nearUri,
      opts?.direction ?? "right",
      outline.CLASS_TYPE === "File" ? "file" : "symbol"
    );
    const card = this.createCardAt(outline, pos.x, pos.y);
    if (opts?.focus) this.focusCard(card.uri);
    return card;
  }

  private createCardAt(
    outline: OutlineSymbolDto | OutlineFileDto,
    x: number,
    y: number,
    opts?: {
      width?: number;
      height?: number;
      varCollapsed?: boolean;
      commentsHidden?: boolean;
      showGvl?: boolean;
    }
  ): CodeCard {
    const card = new CodeCard(
      outline,
      x,
      y,
      {
        getZoom: () => this.viewport.getState().zoom,
        onSelect: (uri) => this.selectCard(uri),
        onToggleSelect: (uri) => this.toggleSelectCard(uri),
        isInMultiSelection: (uri) =>
          this.selectedUris.size > 1 && this.selectedUris.has(uri.toLowerCase()),
        onGroupDragStart: (uri) => this.startCardDrag(uri),
        onGroupDragMove: (dx, dy) => this.moveDraggedCards(dx, dy),
        onGroupDragEnd: () => this.endCardDrag(),
        onResizeStart: (uri) => this.edgesLayer.setInteractingUris([uri]),
        onResizeEnd: () => this.edgesLayer.setInteractingUris([]),
        onCodeScroll: (uri) => this.handleCardCodeScroll(uri),
        onSelectDownstream: (uri) => this.selectDownstream(uri),
        onHoverChange: (uri) => {
          this.hoveredUri = uri;
          this.syncFocusedEdges();
        },
        onClose: (uri) => this.closeCard(uri),
        onGeometryChange: () => this.syncViewportAndEdges(),
        onNavigateIdent: (uri, line, col, identText) =>
          void this.navigateIdentifier(uri, line, col, identText),
        onOpenMember: (memberUri) => void this.openMemberUri(outline.uri, memberUri),
        onOpenGvlAccess: (info) => void this.openGvlAccess(info),
        onOpenParent: (uri) => void this.openParent(uri),
        onShowInCode: (uri, line1, qualifiedName, kind) =>
          this.bridge.notifyHost("host/openRawSource", {
            uri,
            line: Math.max(0, line1 - 1),
            qualifiedName,
            kind
          }),
        onHeaderContextMenu: (ev, uri) => this.showHeaderContextMenu(ev, uri),
        onIdentContextMenu: (ev, uri, line, col, identText) =>
          this.showIdentContextMenu(ev, uri, line, col, identText)
      },
      {
        ...opts,
        commentsHidden: opts?.commentsHidden ?? this.globalCommentsHidden
      }
    );

    card.setDirty(this.isCardDirty(card));
    this.cards.set(outline.uri.toLowerCase(), card);
    this.viewport.cardsLayerEl.appendChild(card.el);
    this.syncViewportAndEdges();
    return card;
  }

  private closeCard(uri: string, closeGroup = true): void {
    const key = uri.toLowerCase();
    if (!this.cards.has(key)) return;

    if (closeGroup && this.selectedUris.size > 1 && this.selectedUris.has(key)) {
      this.closeSelectedCards();
      return;
    }

    this.removeSingleCard(key);
    this.selectedUris.delete(key);
    if (this.cascadeRootUri === key) {
      this.cascadeRootUri = null;
    }
    if (!this.selectedUri && this.selectedUris.size > 0) {
      const remaining = Array.from(this.selectedUris);
      for (let i = remaining.length - 1; i >= 0; i--) {
        const card = this.cards.get(remaining[i]);
        if (card) {
          this.selectedUri = card.uri;
          break;
        }
      }
    }
    if (this.selectedUris.size === 0) {
      this.selectionSource = "none";
    }
    this.syncSelectionUi();
  }

  private closeSelectedCards(): void {
    const toClose = Array.from(this.selectedUris).filter((k) => this.cards.has(k));
    if (toClose.length === 0) return;

    const wasCascade = this.cascadeRootUri !== null;
    this.cascadeRootUri = null;
    this.selectedUris.clear();
    this.selectedUri = null;
    this.selectionSource = "none";

    for (const targetKey of toClose) {
      this.removeSingleCard(targetKey);
    }
    this.syncSelectionUi();
    this.statusBar.setStatus(
      wasCascade
        ? `Closed ${toClose.length} linked card(s).`
        : `Closed ${toClose.length} selected card(s).`
    );
  }

  private removeSingleCard(key: string): void {
    const card = this.cards.get(key);
    if (!card) return;
    card.dispose();
    card.el.remove();
    this.cards.delete(key);
    this.variableTooltip.hide();
    this.edgeRefsPopover.hide();
    this.removeEdgesMatching((_e, s, t) => s === key || t === key);
    if (this.selectedUri?.toLowerCase() === key) this.selectedUri = null;
    if (this.hoveredUri?.toLowerCase() === key) this.hoveredUri = null;
  }

  private async runAutoLayout(): Promise<void> {
    if (this.autoLayoutRunning) return;
    if (this.cards.size === 0) {
      this.statusBar.setStatus("No cards on canvas to arrange.");
      return;
    }

    const gen = ++this.layoutGeneration;
    this.autoLayoutRunning = true;
    const scrollPositions = new Map<CodeCard, { top: number; left: number }>();
    for (const c of this.cards.values()) {
      scrollPositions.set(c, c.getScrollPosition());
    }
    const viewportEl = this.viewport.rootEl;
    const prevLod = viewportEl.dataset.lod;
    let fitted = false;
    const restoreScrollPositions = (): void => {
      for (const [card, pos] of scrollPositions) {
        if (pos.top > 0 || pos.left > 0) {
          card.setScrollPosition(pos.top, pos.left);
        }
      }
    };

    try {
      // Always measure true full-mode card heights & port anchors even when invoked from compact LOD (< 45%)
      if (prevLod === "compact") {
        viewportEl.dataset.lod = "full";
      }
      const inputs: AutoLayoutCardInput[] = Array.from(this.cards.values()).map((c) => ({
        uri: c.uri,
        x: c.x,
        y: c.y,
        width: c.width,
        height: c.getActualHeight(),
        isOverview: c.kindType === "file",
        kind: c.outline.CLASS_TYPE === "Symbol" ? c.outline.kind : "File",
        getLineAnchorY: (line) => c.getLineAnchorY(line),
        getMemberAnchorY: (targetUri) => c.getMemberAnchorY(targetUri)
      }));
      const positions = computeAutoLayout(inputs, this.edges);
      if (gen !== this.layoutGeneration) {
        return;
      }
      for (const [key, pos] of positions) {
        const card = this.cards.get(key);
        if (card) {
          card.setPosition(pos.x, pos.y);
        }
      }
      for (const edge of this.edges) {
        delete edge.manualOffset;
      }
      // Fit camera against true full-mode rects so compact→full transitions never over-zoom and clip cards
      const fullRects: CardWorldRect[] = inputs.map((inp) => {
        const c = this.cards.get(inp.uri.toLowerCase())!;
        return {
          uri: c.uri,
          title: c.title,
          selected: this.selectedUris.has(c.uri.toLowerCase()),
          x: c.x,
          y: c.y,
          width: c.width,
          height: inp.height
        };
      });
      this.viewport.setCardRectProvider(() => fullRects);
      fitted = true;
      this.viewport.fitAll();
      restoreScrollPositions();
      this.syncViewportAndEdges();
      this.statusBar.setStatus(`Auto-arranged ${positions.size} card(s).`);
    } catch (err) {
      this.statusBar.setStatus(`Auto Layout failed: ${errorMessage(err)}`);
    } finally {
      if (!fitted) {
        if (prevLod !== undefined && viewportEl.dataset.lod !== prevLod) {
          viewportEl.dataset.lod = prevLod;
        }
        restoreScrollPositions();
      }
      this.autoLayoutRunning = false;
    }
  }

  private clearView(): void {
    this.layoutGeneration++;
    this.syncGeneration++;
    this.activeRestoreGen = 0;
    if (this.scrollSettleTimer !== null) {
      window.clearTimeout(this.scrollSettleTimer);
      this.scrollSettleTimer = null;
    }
    this.scrollInteractingUris.clear();
    this.edgesLayer.cancelInteractions();
    this.viewport.cancelInteractions();
    this.variableTooltip.hide();
    this.edgeRefsPopover.hide();
    for (const card of this.cards.values()) {
      card.dispose();
      card.el.remove();
    }
    this.cards.clear();
    this.edges.length = 0;
    this.selectedUri = null;
    this.selectedUris.clear();
    this.selectionSource = "none";
    this.cascadeRootUri = null;
    this.hoveredUri = null;
    this.dragSnapshot = [];
    this.refsPanel.hide();
    this.contextMenu.hide();
    this.syncSelectionUi();
    this.viewport.fitAll();
    this.statusBar.setStatus("Cleared canvas view.");
  }

  private isOnlyOverviewSelected(): boolean {
    if (this.selectedUris.size === 0) return false;
    return Array.from(this.selectedUris).every(
      (k) => this.cards.get(k)?.kindType === "file"
    );
  }

  private syncSelectionUi(): void {
    this.toolbar.setExpandEnabled(!this.isOnlyOverviewSelected());
    this.syncFocusedEdges();
    this.syncViewportAndEdges();
  }

  private clearAllCardSelectedIdents(): void {
    for (const c of this.cards.values()) {
      c.clearLastSelectedIdent();
    }
    window.getSelection()?.removeAllRanges();
  }

  private applySelectionVisuals(): void {
    for (const [key, c] of this.cards) {
      const isSelected = this.selectedUris.has(key);
      c.setSelected(isSelected);
      if (!isSelected) {
        c.clearLastSelectedIdent();
      }
    }
    if (this.selectedUris.size === 0) {
      window.getSelection()?.removeAllRanges();
    }
    if (this.selectedUri) {
      const card = this.cards.get(this.selectedUri.toLowerCase());
      if (card && card.kindType === "symbol") {
        this.toolbar.setSelectedObjectName(card.title);
      }
    }
    this.syncSelectionUi();
  }

  private selectCard(uri: string): void {
    const key = uri.toLowerCase();
    this.selectedUri = uri;
    this.selectedUris = new Set([key]);
    this.selectionSource = "single";
    this.cascadeRootUri = null;
    this.applySelectionVisuals();
  }

  private toggleSelectCard(uri: string): void {
    const key = uri.toLowerCase();
    const card = this.cards.get(key);
    if (!card) return;

    this.cascadeRootUri = null;
    if (this.selectedUris.has(key)) {
      this.selectedUris.delete(key);
      if (this.selectedUri?.toLowerCase() === key) {
        const nextKey = Array.from(this.selectedUris).at(-1);
        this.selectedUri = nextKey ? (this.cards.get(nextKey)?.uri ?? null) : null;
      }
    } else {
      this.selectedUris.add(key);
      this.selectedUri = card.uri;
    }

    this.selectionSource = this.selectedUris.size > 0 ? "ctrlClick" : "none";
    this.applySelectionVisuals();

    if (this.selectedUris.size === 1) {
      this.statusBar.setStatus("Ctrl+Selected 1 card — incident edges promoted to foreground.");
    } else if (this.selectedUris.size > 1) {
      this.statusBar.setStatus(
        `Ctrl+Selected ${this.selectedUris.size} cards — links between selected cards promoted to foreground.`
      );
    }
  }

  private selectByMarquee(
    worldRect: { minX: number; minY: number; maxX: number; maxY: number },
    additive: boolean
  ): void {
    const hitKeys: string[] = [];
    for (const c of this.cards.values()) {
      const h = c.getActualHeight();
      const intersects =
        c.x <= worldRect.maxX &&
        c.x + c.width >= worldRect.minX &&
        c.y <= worldRect.maxY &&
        c.y + h >= worldRect.minY;
      if (intersects) {
        hitKeys.push(c.uri.toLowerCase());
      }
    }

    if (!additive) {
      this.selectedUris.clear();
    }
    for (const k of hitKeys) {
      this.selectedUris.add(k);
    }
    this.cascadeRootUri = null;
    this.selectionSource = this.selectedUris.size > 0 ? "marquee" : "none";

    const lastKey = hitKeys.at(-1) ?? Array.from(this.selectedUris).at(-1);
    this.selectedUri = lastKey ? (this.cards.get(lastKey)?.uri ?? null) : null;

    this.applySelectionVisuals();
    if (this.selectedUris.size > 0) {
      this.statusBar.setStatus(`Selected ${this.selectedUris.size} card(s) via marquee.`);
    }
  }

  private clearSelection(): void {
    this.clearAllCardSelectedIdents();
    if (
      this.selectedUris.size === 0 &&
      !this.selectedUri &&
      !this.cascadeRootUri &&
      this.selectionSource === "none"
    ) {
      return;
    }
    this.selectedUri = null;
    this.selectedUris.clear();
    this.selectionSource = "none";
    this.cascadeRootUri = null;
    this.applySelectionVisuals();
  }

  private startCardDrag(uri: string): void {
    const key = uri.toLowerCase();
    if (this.selectedUris.size > 1 && this.selectedUris.has(key)) {
      this.dragSnapshot = Array.from(this.selectedUris)
        .map((k) => this.cards.get(k))
        .filter((c): c is CodeCard => Boolean(c))
        .map((card) => ({ card, startX: card.x, startY: card.y }));
    } else {
      const card = this.cards.get(key);
      this.dragSnapshot = card ? [{ card, startX: card.x, startY: card.y }] : [];
    }
    this.edgesLayer.setInteractingUris(this.dragSnapshot.map((item) => item.card.uri));
  }

  private moveDraggedCards(dxWorld: number, dyWorld: number): void {
    if (this.dragSnapshot.length === 0) return;
    for (const item of this.dragSnapshot) {
      item.card.setPosition(item.startX + dxWorld, item.startY + dyWorld);
    }
    this.syncViewportAndEdges();
  }

  private endCardDrag(): void {
    this.dragSnapshot = [];
    this.edgesLayer.setInteractingUris([]);
    this.scheduleHostStateSnapshot();
  }

  private handleCardCodeScroll(uri: string): void {
    this.scrollInteractingUris.add(uri.toLowerCase());
    this.edgesLayer.setScrollingUris(this.scrollInteractingUris);
    if (this.scrollSettleTimer !== null) {
      window.clearTimeout(this.scrollSettleTimer);
    }
    this.scrollSettleTimer = window.setTimeout(() => {
      this.scrollSettleTimer = null;
      this.scrollInteractingUris.clear();
      this.edgesLayer.setScrollingUris([]);
      this.scheduleHostStateSnapshot();
    }, 150);
  }

  private collectDownstreamUris(rootUri: string): Set<string> {
    const visited = new Set<string>();
    const rootKey = rootUri.toLowerCase();
    if (!this.cards.has(rootKey)) return visited;

    const queue: string[] = [rootKey];
    visited.add(rootKey);

    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const edge of this.edges) {
        if (edge.sourceUri.toLowerCase() !== curr) continue;
        const dstKey = edge.targetUri.toLowerCase();
        if (!this.cards.has(dstKey) || visited.has(dstKey)) continue;
        visited.add(dstKey);
        queue.push(dstKey);
      }
    }

    return visited;
  }

  private selectDownstream(uri: string): void {
    const key = uri.toLowerCase();
    const card = this.cards.get(key);
    if (!card) return;

    const group = this.collectDownstreamUris(uri);
    this.selectedUri = uri;
    this.selectedUris = group;
    this.selectionSource = group.size > 1 ? "downstream" : "single";
    this.cascadeRootUri = group.size > 1 ? key : null;

    this.applySelectionVisuals();

    if (group.size > 1) {
      this.statusBar.setStatus(
        `Selected '${card.title}' + ${group.size - 1} downstream card(s). Closing '${card.title}' will close all.`
      );
    } else {
      this.statusBar.setStatus(`Selected '${card.title}' (no downstream linked cards).`);
    }
  }

  private syncFocusedEdges(): void {
    if (this.selectionSource === "ctrlClick" && this.selectedUris.size > 0) {
      this.edgesLayer.setFocusedUris(this.selectedUris, "ctrlClick");
    } else if (this.selectedUris.size > 1) {
      this.edgesLayer.setFocusedUris(this.selectedUris, "default");
    } else {
      const focus = this.hoveredUri ?? this.selectedUri;
      this.edgesLayer.setFocusedUris(focus ? new Set([focus]) : new Set(), "default");
    }
    this.syncSecondaryRefDots();
  }

  private getCurrentFocusedUris(): Set<string> {
    if (this.selectionSource === "ctrlClick" && this.selectedUris.size > 0) {
      return this.selectedUris;
    }
    if (this.selectedUris.size > 1) {
      return this.selectedUris;
    }
    const focus = this.hoveredUri ?? this.selectedUri;
    return focus ? new Set([focus.toLowerCase()]) : new Set();
  }

  private syncSecondaryRefDots(): void {
    const dotsByCard = new Map<string, Set<number>>();
    if (this.groupRefsEnabled) {
      const focused = this.getCurrentFocusedUris();
      if (focused.size > 0) {
        for (const edge of this.edges) {
          if (edge.edgeKind === "extends" || edge.edgeKind === "implements") continue;
          const occurrences = edge.occurrences;
          if (!occurrences || occurrences.length <= 1) continue;
          const srcLower = edge.sourceUri.toLowerCase();
          const dstLower = edge.targetUri.toLowerCase();
          const isFocused =
            focused.size === 1
              ? focused.has(srcLower) || focused.has(dstLower)
              : focused.has(srcLower) && focused.has(dstLower);
          if (!isFocused) continue;
          let set = dotsByCard.get(srcLower);
          if (!set) {
            set = new Set<number>();
            dotsByCard.set(srcLower, set);
          }
          for (const occ of occurrences) {
            if (occ.anchorLine !== edge.anchorLine) {
              set.add(occ.anchorLine);
            }
          }
        }
      }
    }

    for (const [key, card] of this.cards) {
      const lines = dotsByCard.get(key);
      card.setSecondaryRefDots(lines ?? []);
    }
  }

  private selectEdgeOccurrence(edge: CanvasEdgeModel, occ: EdgeOccurrenceDto): void {
    edge.anchorLine = occ.anchorLine;
    edge.label = occ.label;
    edge.explicitAnchor = true;
    const srcCard = this.cards.get(edge.sourceUri.toLowerCase());
    if (srcCard) {
      srcCard.highlightLine(occ.anchorLine + 1, { smooth: true });
      const dstCard = this.cards.get(edge.targetUri.toLowerCase());
      if (
        dstCard &&
        dstCard.outline.CLASS_TYPE === "Symbol" &&
        dstCard.outline.kind === "GVL" &&
        srcCard.outline.CLASS_TYPE === "Symbol"
      ) {
        const parts = occ.label.split(".");
        const shortVar = parts.length >= 2 ? `${parts[0]}.${parts[1]}` : occ.label;
        const shortLower = shortVar.toLowerCase();
        const occLower = occ.label.toLowerCase();
        const matchAttr = srcCard.outline.attributes.find((a) => {
          const isGvl = a.kind.startsWith("GVL Read: ") || a.kind.startsWith("GVL Write: ");
          if (!isGvl || !a.definitionRange) return false;
          const varName = a.kind.slice(a.kind.indexOf(": ") + 2).toLowerCase();
          return varName === occLower || varName === shortLower;
        });
        const defLine = matchAttr?.definitionRange?.[0]?.line;
        if (typeof defLine === "number" && defLine >= 0) {
          dstCard.highlightLine(defLine + 1, { smooth: true });
        }
      }
    }
    this.syncViewportAndEdges();
  }

  private async hydrateEdgeOccurrences(expectedGen?: number): Promise<void> {
    if (this.edges.length === 0) return;
    const openSymbolUris = Array.from(this.cards.values())
      .filter((c) => c.kindType === "symbol")
      .map((c) => c.uri);
    if (openSymbolUris.length < 2) return;
    try {
      const links = await this.bridge.call<OpenWindowLinkDto[]>("graph/linkOpenWindows", {
        openUris: openSymbolUris,
        focusUri: null,
        mode: "outgoing"
      });
      if (expectedGen !== undefined && expectedGen !== this.layoutGeneration) {
        return;
      }
      const byPair = new Map<string, EdgeOccurrenceDto[]>();
      for (const l of links) {
        if (l.occurrences && l.occurrences.length > 0) {
          byPair.set(`${l.sourceUri.toLowerCase()}->${l.targetUri.toLowerCase()}`, l.occurrences);
        }
      }
      let changed = false;
      for (const edge of this.edges) {
        const occs = byPair.get(`${edge.sourceUri.toLowerCase()}->${edge.targetUri.toLowerCase()}`);
        if (occs) {
          edge.occurrences = occs;
          changed = true;
        }
      }
      if (changed) {
        this.syncSecondaryRefDots();
        this.edgesLayer.setEdges([...this.edges]);
      }
    } catch {
      // Keep restored edges without occurrences if refresh fails
    }
  }

  private focusCard(uri: string): void {
    const card = this.cards.get(uri.toLowerCase());
    if (!card) return;
    this.selectCard(card.uri);
    this.viewport.focusRect({
      x: card.x,
      y: card.y,
      width: card.width,
      height: card.getActualHeight()
    });
  }

  private getSelectedSymbolCard(): CodeCard | null {
    if (this.selectedUri) {
      const active = this.cards.get(this.selectedUri.toLowerCase());
      if (active && active.kindType === "symbol") {
        return active;
      }
    }
    const keys = Array.from(this.selectedUris);
    for (let i = keys.length - 1; i >= 0; i--) {
      const card = this.cards.get(keys[i]);
      if (card && card.kindType === "symbol") {
        return card;
      }
    }
    return null;
  }

  private handleEdgeOffsetChange(edgeId: string, manualOffset: number | undefined): void {
    const target = this.edges.find((e) => e.id === edgeId);
    if (!target) return;
    if (typeof manualOffset === "number" && Number.isFinite(manualOffset)) {
      target.manualOffset = manualOffset;
    } else {
      delete target.manualOffset;
    }
    this.scheduleHostStateSnapshot();
  }

  private upsertEdge(next: CanvasEdgeModel): void {
    const srcLower = next.sourceUri.toLowerCase();
    const dstLower = next.targetUri.toLowerCase();
    const idx = this.edges.findIndex(
      (e) =>
        e.sourceUri.toLowerCase() === srcLower &&
        e.targetUri.toLowerCase() === dstLower &&
        Boolean(e.extra) === Boolean(next.extra)
    );
    if (idx >= 0) {
      const existing = this.edges[idx];
      const keepExistingMeta =
        edgeKindPriority(existing.edgeKind) > edgeKindPriority(next.edgeKind);
      const existingIsInherit =
        existing.edgeKind === "extends" || existing.edgeKind === "implements";
      const keepExistingExplicit =
        !existingIsInherit && Boolean(existing.explicitAnchor) && !next.explicitAnchor;
      const takeNextAnchor =
        Boolean(next.explicitAnchor) && !existingIsInherit
          ? true
          : !keepExistingMeta && !keepExistingExplicit;
      this.edges[idx] = {
        ...next,
        edgeKind: keepExistingMeta ? existing.edgeKind : next.edgeKind,
        label: takeNextAnchor ? next.label : existing.label,
        anchorLine: takeNextAnchor
          ? next.anchorLine
          : (existing.anchorLine ?? next.anchorLine),
        manualOffset: next.manualOffset ?? existing.manualOffset,
        occurrences: next.occurrences ?? existing.occurrences,
        explicitAnchor: existingIsInherit
          ? existing.explicitAnchor
          : Boolean(next.explicitAnchor || existing.explicitAnchor)
      };
    } else if (!next.extra) {
      // Upgrade an existing extra edge for the same pair into the primary edge instead of duplicating.
      const extraIdx = this.edges.findIndex(
        (e) =>
          Boolean(e.extra) &&
          e.sourceUri.toLowerCase() === srcLower &&
          e.targetUri.toLowerCase() === dstLower
      );
      if (extraIdx >= 0) {
        const existing = this.edges[extraIdx];
        const keepExistingMeta =
          edgeKindPriority(existing.edgeKind) > edgeKindPriority(next.edgeKind);
        const existingIsInherit =
          existing.edgeKind === "extends" || existing.edgeKind === "implements";
        const keepExistingExplicit =
          !existingIsInherit && Boolean(existing.explicitAnchor) && !next.explicitAnchor;
        const takeNextAnchor =
          Boolean(next.explicitAnchor) && !existingIsInherit
            ? true
            : !keepExistingMeta && !keepExistingExplicit;
        this.edges[extraIdx] = {
          ...next,
          extra: false,
          edgeKind: keepExistingMeta ? existing.edgeKind : next.edgeKind,
          label: takeNextAnchor ? next.label : existing.label,
          anchorLine: takeNextAnchor
            ? next.anchorLine
            : (existing.anchorLine ?? next.anchorLine),
          manualOffset: next.manualOffset ?? existing.manualOffset,
          occurrences: next.occurrences ?? existing.occurrences,
          explicitAnchor: existingIsInherit
            ? existing.explicitAnchor
            : Boolean(next.explicitAnchor || existing.explicitAnchor)
        };
      } else {
        this.edges.push(next);
      }
    } else {
      this.edges.push(next);
    }
  }

  private syncViewportAndEdges(): void {
    const boxes = new Map<string, EdgeCardBox>();
    const rects: CardWorldRect[] = [];
    const nodeMenu: Array<{ uri: string; title: string }> = [];

    for (const c of this.cards.values()) {
      const h = c.getActualHeight();
      const bodyBounds = c.getBodyWorldBounds();
      const selected = this.selectedUris.has(c.uri.toLowerCase());
      boxes.set(c.uri.toLowerCase(), {
        uri: c.uri,
        x: c.x,
        y: c.y,
        width: c.width,
        height: h,
        bodyTop: bodyBounds.top,
        bodyBottom: bodyBounds.bottom,
        getLineAnchorY: (line) => c.getLineAnchorY(line),
        getMemberAnchorY: (targetUri) => c.getMemberAnchorY(targetUri)
      });
      rects.push({ uri: c.uri, title: c.title, selected, x: c.x, y: c.y, width: c.width, height: h });
      nodeMenu.push({ uri: c.uri, title: c.title });
    }

    this.viewport.setCardRectProvider(() => rects);
    this.edgesLayer.setCardBoxes(boxes);
    this.edgesLayer.setEdges([...this.edges]);
    this.syncSecondaryRefDots();
    this.canvasControls.setOpenNodes(nodeMenu, this.selectedUri);

    let visibleEdges = 0;
    for (const e of this.edges) {
      const s = e.sourceUri.toLowerCase();
      const t = e.targetUri.toLowerCase();
      if (s !== t && boxes.has(s) && boxes.has(t)) {
        visibleEdges++;
      }
    }
    this.statusBar.setCounts(this.cards.size, visibleEdges);
    this.scheduleHostStateSnapshot();
  }

  private findOpenPosition(
    nearUri: string | undefined,
    direction: "left" | "right",
    kindType: "symbol" | "file" = "symbol"
  ): { x: number; y: number } {
    const cardW = kindType === "file" ? 360 : 470;
    const cardH = kindType === "file" ? 420 : 340;
    const gapX = 96;
    const gapY = 40;

    const anchor = nearUri ? this.cards.get(nearUri.toLowerCase()) : undefined;
    const baseX = anchor
      ? direction === "left"
        ? anchor.x - cardW - gapX
        : anchor.x + anchor.width + gapX
      : 60;
    const baseY = anchor ? anchor.y : 60;

    let candidateY = baseY;
    for (let attempt = 0; attempt < 20; attempt++) {
      let overlaps = false;
      for (const c of this.cards.values()) {
        const ch = c.getActualHeight();
        if (
          baseX < c.x + c.width + 24 &&
          baseX + cardW + 24 > c.x &&
          candidateY < c.y + ch + 24 &&
          candidateY + cardH + 24 > c.y
        ) {
          overlaps = true;
          candidateY = c.y + ch + gapY;
          break;
        }
      }
      if (!overlaps) break;
    }

    return { x: baseX, y: candidateY };
  }

  private showHeaderContextMenu(ev: MouseEvent, uri: string): void {
    const card = this.cards.get(uri.toLowerCase());
    if (!card) return;
    const key = uri.toLowerCase();
    const inMulti = this.selectedUris.size > 1 && this.selectedUris.has(key);
    const closeLabel =
      this.cascadeRootUri === key && this.selectedUris.size > 1
        ? `Close Card & Linked (${this.selectedUris.size})`
        : inMulti
          ? `Close Selected (${this.selectedUris.size})`
          : "Close Card";

    if (card.kindType === "file") {
      this.contextMenu.show(ev.clientX, ev.clientY, [
        {
          type: "item",
          label: closeLabel,
          onClick: () => this.closeCard(uri)
        }
      ]);
      return;
    }

    this.contextMenu.show(ev.clientX, ev.clientY, [
      { type: "item", label: "Expand", onClick: () => void this.expandObject(card.title, 1) },
      { type: "separator" },
      { type: "item", label: "Link Open: Outgoing", onClick: () => void this.linkOpenWindows(uri, "outgoing") },
      { type: "item", label: "Link Open: Incoming", onClick: () => void this.linkOpenWindows(uri, "incoming") },
      { type: "item", label: "Link Open: Both", onClick: () => void this.linkOpenWindows(uri, "both") },
      { type: "item", label: "Clear Link", onClick: () => this.clearLinks(uri) },
      { type: "separator" },
      { type: "item", label: "Find References in Project", onClick: () => void this.findReferences(uri) },
      { type: "item", label: "Open Parent / Overview", onClick: () => void this.openParent(uri) },
      {
        type: "item",
        label: "Go to Definition (IDE)",
        onClick: () => {
          const line =
            card.kindType === "symbol" ? (card.outline as OutlineSymbolDto).declarationPhysicalStartLine - 1 : 0;
          const kind = card.kindType === "symbol" ? (card.outline as OutlineSymbolDto).kind : undefined;
          this.bridge.notifyHost("host/openRawSource", {
            uri,
            line: Math.max(0, line),
            qualifiedName: card.title,
            kind
          });
        }
      },
      { type: "separator" },
      {
        type: "item",
        label: closeLabel,
        onClick: () => this.closeCard(uri)
      }
    ]);
  }

  private showIdentContextMenu(
    ev: MouseEvent,
    uri: string,
    line: number,
    col: number,
    identText?: string
  ): void {
    this.contextMenu.show(ev.clientX, ev.clientY, [
      {
        type: "item",
        label: "Open Definition (F12)",
        onClick: () => void this.navigateIdentifier(uri, line, col, identText)
      },
      {
        type: "item",
        label: "Find References in Project",
        onClick: () => void this.findReferences(uri, line, col, identText)
      }
    ]);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function edgeKindPriority(kind: EdgeKind): number {
  switch (kind) {
    case "extends":
      return 4;
    case "implements":
      return 3;
    case "gvlWrite":
      return 2;
    default:
      return 1;
  }
}

const appRoot = document.getElementById("app");
if (appRoot) {
  new VisualizerApp(appRoot);
}
