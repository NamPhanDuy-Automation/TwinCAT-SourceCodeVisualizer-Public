import type { CanvasEdgeModel, EdgeKind, EdgeStyleMode } from "../types.ts";
import {
  clamp,
  type DragAxis,
  type EdgeCardBox,
  type RoutedEdgeGeometry
} from "./edgeRouter.ts";
import { computeOvgEdgeGeometries } from "./ovgRouter.ts";

export type { EdgeCardBox } from "./edgeRouter.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

export type EdgeFocusMode = "default" | "ctrlClick";

const FALLBACK_EDGE_COLOR_REST = "#5A5A5E";
const EDGE_COLOR_FOCUS = "#007ACC";
const EDGE_HOLLOW_FILL = "#1E1E1E";

function readCssEdgeRestColor(): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return FALLBACK_EDGE_COLOR_REST;
  }
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue("--tc-edge-rest")
    .trim();
  return value || FALLBACK_EDGE_COLOR_REST;
}

interface EdgeDragState {
  edgeId: string;
  axis: DragAxis;
  startClient: number;
  initialManualOffset: number;
  minOffset: number;
  maxOffset: number;
  hasMoved: boolean;
}

function getEdgeVisualStyle(kind: EdgeKind): { dashArray: string | null; hollowArrow: boolean } {
  if (kind === "extends") {
    return { dashArray: "6 4", hollowArrow: true };
  }
  if (kind === "implements") {
    return { dashArray: "2 3", hollowArrow: true };
  }
  return { dashArray: null, hollowArrow: false };
}

export class EdgesSvgLayer {
  private readonly bgSvg: SVGSVGElement;
  private readonly fgSvg: SVGSVGElement;
  private readonly worldEl: HTMLElement;
  private readonly edgeColorRest: string;
  private getZoom: () => number;
  private onEdgeOffsetChange?: (edgeId: string, manualOffset: number | undefined) => void;
  private edges: CanvasEdgeModel[] = [];
  private cardBoxes = new Map<string, EdgeCardBox>();
  private focusedUris = new Set<string>();
  private focusMode: EdgeFocusMode = "default";
  private edgeStyle: EdgeStyleMode = "smoothstep";
  private showEdgeLabels = false;
  private groupRefsEnabled = false;
  private labelsSuppressed = false;
  private rafHandle: number | null = null;
  private dragState: EdgeDragState | null = null;
  private interactingUris = new Set<string>();
  private scrollingUris = new Set<string>();
  private cachedFullGeometries = new Map<string, RoutedEdgeGeometry>();
  private getViewportWorldBottom?: () => number;
  private onOpenOccurrencesPopover?: (edge: CanvasEdgeModel, anchorRect: DOMRect) => void;

  constructor(
    worldEl: HTMLElement,
    getZoom: () => number,
    onEdgeOffsetChange?: (edgeId: string, manualOffset: number | undefined) => void,
    getViewportWorldBottom?: () => number,
    onOpenOccurrencesPopover?: (edge: CanvasEdgeModel, anchorRect: DOMRect) => void
  ) {
    this.worldEl = worldEl;
    this.edgeColorRest = readCssEdgeRestColor();
    this.getZoom = getZoom;
    this.onEdgeOffsetChange = onEdgeOffsetChange;
    this.getViewportWorldBottom = getViewportWorldBottom;
    this.onOpenOccurrencesPopover = onOpenOccurrencesPopover;

    this.bgSvg = this.createSvgLayer("tc-edges-svg tc-edges-bg", "bg");
    this.fgSvg = this.createSvgLayer("tc-edges-svg tc-edges-fg", "fg");

    // Insert bgSvg before cards layer, fgSvg after cards layer
    this.worldEl.insertBefore(this.bgSvg, this.worldEl.firstChild);
    this.worldEl.appendChild(this.fgSvg);

    this.bindDragListeners();
  }

  setCardBoxes(boxes: Map<string, EdgeCardBox>): void {
    this.cardBoxes = boxes;
    this.scheduleRender();
  }

  setEdges(edges: CanvasEdgeModel[]): void {
    this.edges = edges;
    this.scheduleRender();
  }

  getEdges(): CanvasEdgeModel[] {
    return this.edges;
  }

  setEdgeStyle(style: EdgeStyleMode): void {
    this.edgeStyle = style;
    this.scheduleRender();
  }

  getEdgeStyle(): EdgeStyleMode {
    return this.edgeStyle;
  }

  setZoom(zoom: number): void {
    const suppressed = zoom < 0.5;
    if (suppressed === this.labelsSuppressed) return;
    this.labelsSuppressed = suppressed;
    this.bgSvg.classList.toggle("tc-labels-suppressed", suppressed);
    this.fgSvg.classList.toggle("tc-labels-suppressed", suppressed);
  }

  setShowEdgeLabels(show: boolean): void {
    if (this.showEdgeLabels === show) return;
    this.showEdgeLabels = show;
    this.scheduleRender();
  }

  getShowEdgeLabels(): boolean {
    return this.showEdgeLabels;
  }

  setGroupRefs(enabled: boolean): void {
    if (this.groupRefsEnabled === enabled) return;
    this.groupRefsEnabled = enabled;
    this.scheduleRender();
  }

  getGroupRefs(): boolean {
    return this.groupRefsEnabled;
  }

  setFocusedUris(uris: ReadonlySet<string>, mode: EdgeFocusMode = "default"): void {
    const next = new Set<string>();
    for (const u of uris) {
      if (u) next.add(u.toLowerCase());
    }
    if (
      this.focusMode === mode &&
      next.size === this.focusedUris.size &&
      Array.from(next).every((u) => this.focusedUris.has(u))
    ) {
      return;
    }
    this.focusedUris = next;
    this.focusMode = mode;
    this.scheduleRender();
  }

  setInteractingUris(uris: Iterable<string>): void {
    const next = new Set<string>();
    for (const u of uris) {
      if (u) next.add(u.toLowerCase());
    }
    const unchanged =
      next.size === this.interactingUris.size &&
      Array.from(next).every((u) => this.interactingUris.has(u));
    if (unchanged) return;
    this.interactingUris = next;
    if (next.size === 0) {
      this.scheduleRender();
    }
  }

  setScrollingUris(uris: Iterable<string>): void {
    const next = new Set<string>();
    for (const u of uris) {
      if (u) next.add(u.toLowerCase());
    }
    this.scrollingUris = next;
    this.scheduleRender();
  }

  cancelInteractions(): void {
    const hadDrag = this.dragState !== null;
    this.dragState = null;
    document.body.classList.remove("tc-edge-dragging-x", "tc-edge-dragging-y");
    const hadActive = this.interactingUris.size > 0 || this.scrollingUris.size > 0;
    this.interactingUris.clear();
    this.scrollingUris.clear();
    if (hadDrag || hadActive) {
      this.scheduleRender();
    }
  }

  scheduleRender(): void {
    if (this.rafHandle !== null) return;
    this.rafHandle = requestAnimationFrame(() => {
      this.rafHandle = null;
      this.renderNow();
    });
  }

  renderNow(): void {
    this.clearChildren(this.bgSvg);
    this.clearChildren(this.fgSvg);

    this.setZoom(this.getZoom());
    const showLabels = this.showEdgeLabels;
    const bgRestGroups: SVGGElement[] = [];
    const bgFocusGroups: SVGGElement[] = [];
    const hitLines: SVGLineElement[] = [];

    const geometries = computeOvgEdgeGeometries(this.edges, this.cardBoxes, this.edgeStyle, {
      focusedUris: this.focusedUris,
      draggedEdgeId: this.dragState?.edgeId,
      interactingUris: this.interactingUris,
      scrollingUris: this.scrollingUris,
      cachedGeometries: this.cachedFullGeometries,
      viewportWorldBottom: this.getViewportWorldBottom?.(),
      groupRefsEnabled: this.groupRefsEnabled
    });
    if (this.interactingUris.size === 0 && this.scrollingUris.size === 0) {
      this.cachedFullGeometries = geometries;
    }

    for (const edge of this.edges) {
      const src = this.cardBoxes.get(edge.sourceUri.toLowerCase());
      const dst = this.cardBoxes.get(edge.targetUri.toLowerCase());
      const geom = geometries.get(edge.id);
      if (!src || !dst || src === dst || !geom) continue;

      const srcLower = edge.sourceUri.toLowerCase();
      const dstLower = edge.targetUri.toLowerCase();
      const isCtrlClick = this.focusMode === "ctrlClick" && this.focusedUris.size > 0;
      const isFocused =
        this.focusedUris.size === 1
          ? this.focusedUris.has(srcLower) || this.focusedUris.has(dstLower)
          : this.focusedUris.size > 1 &&
            this.focusedUris.has(srcLower) &&
            this.focusedUris.has(dstLower);

      const isDragged = this.dragState?.edgeId === edge.id;
      const isHighlighted = isFocused || isDragged;

      const occluded =
        isHighlighted &&
        !isCtrlClick &&
        !isDragged &&
        (rectsOverlap(src, dst, 4) || this.edgeCrossesAnyCardInterior(geom));
      const layer: "bg" | "fg" = isHighlighted && !occluded ? "fg" : "bg";
      const color = isHighlighted ? EDGE_COLOR_FOCUS : this.edgeColorRest;
      const opacity = isHighlighted ? (occluded ? "0.85" : "1") : "0.8";
      const visual = getEdgeVisualStyle(edge.edgeKind);
      const markerPrefix = visual.hollowArrow ? "tc-arrow-hollow" : "tc-arrow";
      const markerId = isHighlighted
        ? `${markerPrefix}-focus-${layer}`
        : `${markerPrefix}-rest-bg`;

      const group = document.createElementNS(SVG_NS, "g");

      const pathClasses = ["tc-edge-path"];
      if (isHighlighted) pathClasses.push("is-focused");
      if (edge.edgeKind === "extends") pathClasses.push("is-extends");
      else if (edge.edgeKind === "implements") pathClasses.push("is-implements");

      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("class", pathClasses.join(" "));
      path.setAttribute("d", geom.d);
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", color);
      path.setAttribute("stroke-width", isHighlighted ? "2" : "1.5");
      path.setAttribute("stroke-opacity", opacity);
      path.setAttribute("marker-end", `url(#${markerId})`);
      if (visual.dashArray) {
        path.setAttribute("stroke-dasharray", visual.dashArray);
      }
      group.appendChild(path);

      if (isHighlighted && showLabels && edge.label) {
        const isInheritance = edge.edgeKind === "extends" || edge.edgeKind === "implements";
        const occCount = edge.occurrences?.length ?? 0;
        const isGrouped = this.groupRefsEnabled && !isInheritance && occCount > 1;
        const extraSuffix = isGrouped ? ` (+${occCount - 1})` : "";
        const shortLabel = edge.label.length > 28 ? edge.label.slice(0, 27) + "…" : edge.label;
        const labelW = Math.max(36, (shortLabel.length + extraSuffix.length) * 6.5 + 14);
        const labelH = 18;
        const labelY = geom.midY;

        const labelGroup = document.createElementNS(SVG_NS, "g");
        labelGroup.setAttribute(
          "class",
          isGrouped ? "tc-edge-label is-grouped" : "tc-edge-label"
        );

        const pill = document.createElementNS(SVG_NS, "rect");
        pill.setAttribute("x", String(geom.midX - labelW / 2));
        pill.setAttribute("y", String(labelY - labelH / 2));
        pill.setAttribute("width", String(labelW));
        pill.setAttribute("height", String(labelH));
        pill.setAttribute("rx", "2");
        pill.setAttribute("ry", "2");
        pill.setAttribute("class", "tc-edge-label-bg");
        pill.setAttribute("stroke", EDGE_COLOR_FOCUS);
        labelGroup.appendChild(pill);

        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", String(geom.midX));
        text.setAttribute("y", String(labelY));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("dominant-baseline", "central");
        text.setAttribute("class", "tc-edge-label-text");
        if (isGrouped) {
          text.appendChild(document.createTextNode(shortLabel));
          const countSpan = document.createElementNS(SVG_NS, "tspan");
          countSpan.setAttribute("class", "tc-edge-label-count");
          countSpan.textContent = extraSuffix;
          text.appendChild(countSpan);

          labelGroup.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          labelGroup.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpenOccurrencesPopover?.(edge, pill.getBoundingClientRect());
          });
        } else {
          text.textContent = shortLabel;
        }
        labelGroup.appendChild(text);

        group.appendChild(labelGroup);
      }

      if (layer === "fg") {
        this.fgSvg.appendChild(group);
      } else if (isHighlighted) {
        bgFocusGroups.push(group);
      } else {
        bgRestGroups.push(group);
      }

      // Render segment-only transparent hit-stroke strictly on bgSvg so cards always stay on top
      if (this.edgeStyle === "smoothstep" && geom.draggableSegment) {
        hitLines.push(this.createDraggableHitLine(edge, geom));
      }
    }

    for (const g of bgRestGroups) this.bgSvg.appendChild(g);
    for (const g of bgFocusGroups) this.bgSvg.appendChild(g);
    for (const hit of hitLines) this.bgSvg.appendChild(hit);
  }

  private createDraggableHitLine(
    edge: CanvasEdgeModel,
    geom: RoutedEdgeGeometry
  ): SVGLineElement {
    const seg = geom.draggableSegment!;
    const hit = document.createElementNS(SVG_NS, "line");
    hit.setAttribute(
      "class",
      seg.axis === "x" ? "tc-edge-hit tc-edge-hit-x" : "tc-edge-hit tc-edge-hit-y"
    );
    hit.setAttribute("x1", String(seg.p1.x));
    hit.setAttribute("y1", String(seg.p1.y));
    hit.setAttribute("x2", String(seg.p2.x));
    hit.setAttribute("y2", String(seg.p2.y));
    hit.setAttribute("stroke", "transparent");
    hit.setAttribute("stroke-width", "12");

    hit.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      this.dragState = {
        edgeId: edge.id,
        axis: seg.axis,
        startClient: seg.axis === "x" ? e.clientX : e.clientY,
        initialManualOffset: geom.appliedCoord - geom.autoCoord,
        minOffset: geom.minCoord - geom.autoCoord,
        maxOffset: geom.maxCoord - geom.autoCoord,
        hasMoved: false
      };
    });

    hit.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.dragState = null;
      document.body.classList.remove("tc-edge-dragging-x", "tc-edge-dragging-y");
      delete edge.manualOffset;
      this.onEdgeOffsetChange?.(edge.id, undefined);
      this.scheduleRender();
    });

    return hit;
  }

  private bindDragListeners(): void {
    const finishDrag = () => {
      const drag = this.dragState;
      if (!drag) return;
      this.dragState = null;
      document.body.classList.remove("tc-edge-dragging-x", "tc-edge-dragging-y");
      if (drag.hasMoved) {
        this.scheduleRender();
      }
    };

    window.addEventListener("mousemove", (e) => {
      const drag = this.dragState;
      if (!drag) return;
      if (e.buttons === 0) {
        finishDrag();
        return;
      }

      const currClient = drag.axis === "x" ? e.clientX : e.clientY;
      const deltaClient = currClient - drag.startClient;
      if (!drag.hasMoved && Math.abs(deltaClient) < 2) {
        return;
      }

      if (!drag.hasMoved) {
        drag.hasMoved = true;
        document.body.classList.add(
          drag.axis === "x" ? "tc-edge-dragging-x" : "tc-edge-dragging-y"
        );
      }

      const deltaWorld = deltaClient / Math.max(0.05, this.getZoom());
      const nextOffset = Math.round(
        clamp(drag.initialManualOffset + deltaWorld, drag.minOffset, drag.maxOffset)
      );
      const targetEdge = this.edges.find((item) => item.id === drag.edgeId);
      if (targetEdge && targetEdge.manualOffset !== nextOffset) {
        targetEdge.manualOffset = nextOffset;
        this.onEdgeOffsetChange?.(targetEdge.id, nextOffset);
        this.scheduleRender();
      }
    });

    window.addEventListener("mouseup", finishDrag);
    window.addEventListener("blur", finishDrag);
  }

  private edgeCrossesAnyCardInterior(geom: RoutedEdgeGeometry): boolean {
    for (const box of this.cardBoxes.values()) {
      const left = box.x + 2;
      const right = box.x + box.width - 2;
      const top = box.y + 2;
      const bottom = box.y + box.height - 2;
      if (left >= right || top >= bottom) continue;

      if (geom.points) {
        for (let i = 0; i < geom.points.length - 1; i++) {
          const p = geom.points[i];
          const q = geom.points[i + 1];
          const minX = Math.min(p.x, q.x);
          const maxX = Math.max(p.x, q.x);
          const minY = Math.min(p.y, q.y);
          const maxY = Math.max(p.y, q.y);
          if (maxX > left && minX < right && maxY > top && minY < bottom) {
            return true;
          }
        }
      } else if (geom.bezier) {
        const [p0, p1, p2, p3] = geom.bezier;
        const approxLen =
          Math.hypot(p1.x - p0.x, p1.y - p0.y) +
          Math.hypot(p2.x - p1.x, p2.y - p1.y) +
          Math.hypot(p3.x - p2.x, p3.y - p2.y);
        const steps = Math.max(20, Math.ceil(approxLen / 24));
        for (let step = 1; step < steps; step++) {
          const t = step / steps;
          const mt = 1 - t;
          const x =
            mt * mt * mt * p0.x +
            3 * mt * mt * t * p1.x +
            3 * mt * t * t * p2.x +
            t * t * t * p3.x;
          const y =
            mt * mt * mt * p0.y +
            3 * mt * mt * t * p1.y +
            3 * mt * t * t * p2.y +
            t * t * t * p3.y;
          if (x > left && x < right && y > top && y < bottom) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private createSvgLayer(className: string, suffix: "bg" | "fg"): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", className);
    svg.setAttribute("width", "1");
    svg.setAttribute("height", "1");
    if (this.labelsSuppressed) {
      svg.classList.add("tc-labels-suppressed");
    }

    const defs = document.createElementNS(SVG_NS, "defs");
    const markers: Array<{
      id: string;
      color: string;
      size: string;
      hollow: boolean;
      opacity?: string;
    }> = [
      ...(suffix === "bg"
        ? [
            { id: "tc-arrow-rest-bg", color: this.edgeColorRest, size: "5", hollow: false, opacity: "0.8" },
            { id: "tc-arrow-hollow-rest-bg", color: this.edgeColorRest, size: "7", hollow: true, opacity: "0.8" }
          ]
        : []),
      {
        id: `tc-arrow-focus-${suffix}`,
        color: EDGE_COLOR_FOCUS,
        size: "6",
        hollow: false,
        opacity: suffix === "bg" ? "0.85" : undefined
      },
      {
        id: `tc-arrow-hollow-focus-${suffix}`,
        color: EDGE_COLOR_FOCUS,
        size: "6.5",
        hollow: true,
        opacity: suffix === "bg" ? "0.85" : undefined
      }
    ];
    for (const m of markers) {
      const marker = document.createElementNS(SVG_NS, "marker");
      marker.setAttribute("id", m.id);
      marker.setAttribute("viewBox", m.hollow ? "0 0 12 12" : "0 0 10 10");
      marker.setAttribute("refX", m.hollow ? "10.5" : "9");
      marker.setAttribute("refY", m.hollow ? "6" : "5");
      marker.setAttribute("markerWidth", m.size);
      marker.setAttribute("markerHeight", m.size);
      marker.setAttribute("orient", "auto-start-reverse");

      const arrowPath = document.createElementNS(SVG_NS, "path");
      if (m.hollow) {
        arrowPath.setAttribute("d", "M 1 1.5 L 10.5 6 L 1 10.5 z");
        arrowPath.setAttribute("fill", EDGE_HOLLOW_FILL);
        arrowPath.setAttribute("stroke", m.color);
        arrowPath.setAttribute("stroke-width", "1.5");
        arrowPath.setAttribute("stroke-linejoin", "miter");
        if (m.opacity) {
          arrowPath.setAttribute("stroke-opacity", m.opacity);
        }
      } else {
        arrowPath.setAttribute("d", "M 0 1.5 L 9 5 L 0 8.5 z");
        arrowPath.setAttribute("fill", m.color);
        if (m.opacity) {
          arrowPath.setAttribute("fill-opacity", m.opacity);
        }
      }
      marker.appendChild(arrowPath);
      defs.appendChild(marker);
    }

    svg.appendChild(defs);
    return svg;
  }

  private clearChildren(svg: SVGSVGElement): void {
    while (svg.childNodes.length > 1) {
      svg.removeChild(svg.lastChild!);
    }
  }
}

function rectsOverlap(a: EdgeCardBox, b: EdgeCardBox, pad = 4): boolean {
  return (
    a.x < b.x + b.width + pad &&
    a.x + a.width + pad > b.x &&
    a.y < b.y + b.height + pad &&
    a.y + a.height + pad > b.y
  );
}
