import type { CanvasEdgeModel, CanvasV2Edge, CanvasV2File, CanvasV2Node, EdgeKind, EdgeStyleMode } from "../types.ts";
import { MAX_ZOOM, MIN_ZOOM, type ViewportState } from "../canvas/viewport.ts";
import type { CodeCard } from "../components/CodeCard.ts";

const MAX_COORD = 1e5;
const MAX_MANUAL_OFFSET = 10_000;
const MAX_CARD_WIDTH = 4000;
const MAX_CARD_HEIGHT = 4000;
const MAX_CANVAS_NODES = 1000;
const MAX_CANVAS_EDGES = 5000;

function clampFinite(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function normalizeEdgeKind(raw: unknown): EdgeKind {
  switch (raw) {
    case "extends":
    case "implements":
    case "gvlWrite":
    case "outgoing":
    case "incoming":
      return raw;
    default:
      return "call";
  }
}

export function exportCanvasV2(
  viewport: ViewportState,
  edgeStyle: EdgeStyleMode,
  cards: CodeCard[],
  edges: CanvasEdgeModel[],
  groupRefs = false
): CanvasV2File {
  return {
    format: "twincat-visualizer-canvas",
    version: 2,
    viewport: {
      x: Math.round(viewport.x),
      y: Math.round(viewport.y),
      zoom: Number(viewport.zoom.toFixed(4))
    },
    edgeStyle,
    groupRefs: Boolean(groupRefs),
    nodes: cards.map((c) => ({
      uri: c.uri,
      qualifiedName: c.title,
      kind: c.kindType,
      x: c.x,
      y: c.y,
      width: c.width,
      height: c.height,
      varCollapsed: c.varCollapsed,
      commentsHidden: c.commentsHidden,
      showGvl: c.showGvl
    })),
    edges: edges.map((e) => ({
      sourceUri: e.sourceUri,
      targetUri: e.targetUri,
      label: e.label,
      edgeKind: e.edgeKind,
      anchorLine: e.anchorLine,
      extra: e.extra,
      manualOffset:
        typeof e.manualOffset === "number" && Number.isFinite(e.manualOffset)
          ? e.manualOffset
          : undefined
    }))
  };
}

export function isCanvasV2(data: unknown): data is CanvasV2File {
  if (!data || typeof data !== "object") return false;
  const obj = data as Partial<CanvasV2File>;
  return (
    obj.format === "twincat-visualizer-canvas" &&
    obj.version === 2 &&
    Array.isArray(obj.nodes) &&
    Array.isArray(obj.edges)
  );
}

export function sanitizeCanvasV2(raw: unknown): CanvasV2File | null {
  if (!isCanvasV2(raw)) return null;
  if (raw.nodes.length > MAX_CANVAS_NODES || raw.edges.length > MAX_CANVAS_EDGES) {
    return null;
  }

  const vp = raw.viewport as unknown;
  if (!vp || typeof vp !== "object") return null;
  const vpObj = vp as Record<string, unknown>;
  if (
    typeof vpObj.x !== "number" || !Number.isFinite(vpObj.x) ||
    typeof vpObj.y !== "number" || !Number.isFinite(vpObj.y) ||
    typeof vpObj.zoom !== "number" || !Number.isFinite(vpObj.zoom)
  ) {
    return null;
  }

  const edgeStyle: EdgeStyleMode = raw.edgeStyle === "bezier" ? "bezier" : "smoothstep";

  const nodes: CanvasV2Node[] = [];
  for (const item of raw.nodes as unknown[]) {
    if (!item || typeof item !== "object") return null;
    const n = item as Record<string, unknown>;
    if (typeof n.uri !== "string" || n.uri.trim().length === 0) return null;
    if (typeof n.x !== "number" || !Number.isFinite(n.x)) return null;
    if (typeof n.y !== "number" || !Number.isFinite(n.y)) return null;

    const kind: "symbol" | "file" = n.kind === "file" ? "file" : "symbol";
    const defaultW = kind === "file" ? 360 : 470;
    const width =
      typeof n.width === "number" && Number.isFinite(n.width)
        ? clampFinite(Math.round(n.width), 280, MAX_CARD_WIDTH)
        : defaultW;
    const height =
      typeof n.height === "number" && Number.isFinite(n.height)
        ? clampFinite(Math.round(n.height), 150, MAX_CARD_HEIGHT)
        : undefined;

    nodes.push({
      uri: n.uri.trim(),
      qualifiedName: typeof n.qualifiedName === "string" ? n.qualifiedName : n.uri.trim(),
      kind,
      x: clampFinite(n.x, -MAX_COORD, MAX_COORD),
      y: clampFinite(n.y, -MAX_COORD, MAX_COORD),
      width,
      height,
      varCollapsed: n.varCollapsed === true,
      commentsHidden: n.commentsHidden !== false,
      showGvl: n.showGvl === true
    });
  }

  const edges: CanvasV2Edge[] = [];
  for (const item of raw.edges as unknown[]) {
    if (!item || typeof item !== "object") return null;
    const e = item as Record<string, unknown>;
    if (typeof e.sourceUri !== "string" || e.sourceUri.trim().length === 0) return null;
    if (typeof e.targetUri !== "string" || e.targetUri.trim().length === 0) return null;
    if (typeof e.label !== "string") return null;

    const anchorLine =
      typeof e.anchorLine === "number" && Number.isInteger(e.anchorLine) && e.anchorLine >= 0
        ? e.anchorLine
        : undefined;
    const manualOffset =
      typeof e.manualOffset === "number" && Number.isFinite(e.manualOffset)
        ? clampFinite(e.manualOffset, -MAX_MANUAL_OFFSET, MAX_MANUAL_OFFSET)
        : undefined;

    edges.push({
      sourceUri: e.sourceUri.trim(),
      targetUri: e.targetUri.trim(),
      label: e.label,
      edgeKind: normalizeEdgeKind(e.edgeKind),
      anchorLine,
      extra: typeof e.extra === "boolean" ? e.extra : undefined,
      manualOffset
    });
  }

  return {
    format: "twincat-visualizer-canvas",
    version: 2,
    viewport: {
      x: clampFinite(vpObj.x, -MAX_COORD, MAX_COORD),
      y: clampFinite(vpObj.y, -MAX_COORD, MAX_COORD),
      zoom: clampFinite(vpObj.zoom, MIN_ZOOM, MAX_ZOOM)
    },
    edgeStyle,
    groupRefs: raw.groupRefs === true,
    nodes,
    edges
  };
}
