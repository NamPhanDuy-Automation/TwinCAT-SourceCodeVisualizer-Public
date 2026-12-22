import type { CanvasEdgeModel, EdgeStyleMode } from "../types.ts";
import {
  buildRoundedOrthogonalPath,
  clamp,
  type DragAxis,
  type DraggableSegment,
  type EdgeCardBox,
  type PortSide,
  type Pt,
  type RoutedEdgeGeometry
} from "./edgeRouter.ts";

const MARGIN = 16;
const STUB_LEN = 20;
const LANE_SPACING = 11; // 10px-12px parallel corridor separation
const CROSSING_GAP = 4; // 4px flat orthogonal crossing gap
const CORNER_RADIUS = 6;
const CARD_CLEARANCE = 6;
const VIEWPORT_BOTTOM_PAD = 36;
const BODY_CLAMP_PAD = 8;
const MIN_PORT_GAP = 6;

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface PortPair {
  srcSide: PortSide;
  dstSide: PortSide;
  sx: number;
  sy: number;
  stubSx: number;
  dx: number;
  dy: number;
  stubDx: number;
}

interface LabelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CardPortBounds {
  minY: number;
  maxY: number;
}

export interface PortAnchorInput {
  id: string;
  cardId: string;
  side: "left" | "right";
  desiredY: number;
  otherEndY: number;
}

export interface OvgRoutingOptions {
  focusedUris?: ReadonlySet<string>;
  draggedEdgeId?: string;
  interactingUris?: ReadonlySet<string>;
  scrollingUris?: ReadonlySet<string>;
  cachedGeometries?: ReadonlyMap<string, RoutedEdgeGeometry>;
  viewportWorldBottom?: number;
  groupRefsEnabled?: boolean;
}

export function getCardPortClampBounds(box: EdgeCardBox): CardPortBounds {
  if (
    typeof box.bodyTop === "number" &&
    typeof box.bodyBottom === "number" &&
    Number.isFinite(box.bodyTop) &&
    Number.isFinite(box.bodyBottom) &&
    box.bodyBottom - box.bodyTop >= BODY_CLAMP_PAD * 2
  ) {
    return {
      minY: box.bodyTop + BODY_CLAMP_PAD,
      maxY: box.bodyBottom - BODY_CLAMP_PAD
    };
  }
  const minY = box.y + 18;
  const maxY = box.y + Math.max(18, box.height - 10);
  return { minY, maxY };
}

/**
 * Pure port-spreading pass: groups outgoing & incoming endpoints by (cardId, side),
 * orders by (desiredY, otherEndY) to eliminate edge X-crossings, and separates coincident
 * or edge-clamped ports by MIN_PORT_GAP (6px) within card body bounds.
 */
export function spreadCardPorts(
  ports: readonly PortAnchorInput[],
  cardBounds: ReadonlyMap<string, CardPortBounds>,
  minGap = MIN_PORT_GAP
): Map<string, number> {
  const result = new Map<string, number>();
  const groups = new Map<string, Array<PortAnchorInput & { clampedY: number }>>();

  for (const p of ports) {
    const key = p.cardId.toLowerCase();
    const bounds = cardBounds.get(key);
    const clampedY = bounds ? clamp(p.desiredY, bounds.minY, bounds.maxY) : p.desiredY;
    const groupKey = `${key}:${p.side}`;
    let list = groups.get(groupKey);
    if (!list) {
      list = [];
      groups.set(groupKey, list);
    }
    list.push({ ...p, clampedY });
  }

  for (const [groupKey, list] of groups) {
    const cardKey = groupKey.slice(0, groupKey.lastIndexOf(":"));
    const bounds = cardBounds.get(cardKey);

    if (list.length === 1) {
      result.set(list[0].id, list[0].clampedY);
      continue;
    }

    // Sort by clamped desiredY, then opposite endpoint Y to prevent immediate X-crossings
    list.sort(
      (a, b) =>
        a.clampedY - b.clampedY ||
        a.otherEndY - b.otherEndY ||
        a.id.localeCompare(b.id)
    );

    const n = list.length;
    const minY = bounds ? bounds.minY : -Infinity;
    const maxY = bounds ? bounds.maxY : Infinity;
    const availH = Number.isFinite(minY) && Number.isFinite(maxY) ? Math.max(0, maxY - minY) : Infinity;
    const gap = n > 1 && (n - 1) * minGap > availH ? availH / (n - 1) : minGap;

    const tMin = Number.isFinite(minY) ? minY : -Infinity;
    const tMax = Number.isFinite(maxY) ? maxY - (n - 1) * gap : Infinity;

    // Bounded isotonic regression (Pool-Adjacent-Violators) on t_i = y_i - i * gap
    const blocks: Array<{ sum: number; count: number }> = [];
    for (let i = 0; i < n; i++) {
      const target = list[i].clampedY - i * gap;
      blocks.push({ sum: target, count: 1 });
      while (blocks.length >= 2) {
        const last = blocks[blocks.length - 1];
        const prev = blocks[blocks.length - 2];
        if (prev.sum / prev.count >= last.sum / last.count) {
          prev.sum += last.sum;
          prev.count += last.count;
          blocks.pop();
        } else {
          break;
        }
      }
    }

    let idx = 0;
    for (const b of blocks) {
      const tVal = clamp(b.sum / b.count, tMin, tMax);
      for (let k = 0; k < b.count; k++) {
        const y = tVal + idx * gap;
        result.set(list[idx].id, Math.round(y * 10) / 10);
        idx++;
      }
    }
  }

  return result;
}

export function computeOvgEdgeGeometries(
  edges: readonly CanvasEdgeModel[],
  cardBoxes: ReadonlyMap<string, EdgeCardBox>,
  edgeStyle: EdgeStyleMode,
  options: OvgRoutingOptions = {}
): Map<string, RoutedEdgeGeometry> {
  const focusedUris = options.focusedUris ?? new Set<string>();
  const draggedEdgeId = options.draggedEdgeId;
  const interactingUris = options.interactingUris ?? new Set<string>();
  const scrollingUris = options.scrollingUris ?? new Set<string>();
  const cachedGeometries = options.cachedGeometries;
  const viewportWorldBottom = options.viewportWorldBottom;
  const groupRefsEnabled = Boolean(options.groupRefsEnabled);

  // Hybrid Drag/Resize Mode: reuse cached full OVG paths for unaffected edges, fast preview ONLY for attached edges
  if (interactingUris.size > 0) {
    const results = new Map<string, RoutedEdgeGeometry>();
    const allBoxes = Array.from(cardBoxes.values());
    const placedFocusedLabels: LabelBox[] = [];
    for (const edge of edges) {
      const srcLower = edge.sourceUri.toLowerCase();
      const dstLower = edge.targetUri.toLowerCase();
      const src = cardBoxes.get(srcLower);
      const dst = cardBoxes.get(dstLower);
      if (!src || !dst || src === dst) continue;

      const isHighlighted = isEdgeFocused(edge, focusedUris) || edge.id === draggedEdgeId;
      const effectiveLabel = getEffectiveEdgeLabel(edge, groupRefsEnabled);
      const touchesInteracting = interactingUris.has(srcLower) || interactingUris.has(dstLower);
      let geom: RoutedEdgeGeometry;
      if (!touchesInteracting && cachedGeometries?.has(edge.id)) {
        geom = cachedGeometries.get(edge.id)!;
      } else {
        geom = computeFastPreviewForEdge(edge, src, dst, edgeStyle);
        const labelPos = geom.points
          ? computePolylineLabelPosition(
              geom.points,
              effectiveLabel,
              isHighlighted ? placedFocusedLabels : [],
              allBoxes,
              viewportWorldBottom
            )
          : geom.bezier
            ? computeBezierLabelPosition(
                geom.bezier,
                effectiveLabel,
                isHighlighted ? placedFocusedLabels : [],
                allBoxes,
                viewportWorldBottom
              )
            : { x: geom.midX, y: geom.midY };
        geom = { ...geom, midX: labelPos.x, midY: labelPos.y };
      }
      if (isHighlighted && effectiveLabel) {
        const w = estimateLabelWidth(effectiveLabel);
        placedFocusedLabels.push({ x: geom.midX - w / 2, y: geom.midY - LABEL_H / 2, w, h: LABEL_H });
      }
      results.set(edge.id, geom);
    }
    return results;
  }

  // Elastic Endpoint Sliding Mode on .tc-card-body scroll (zero A* re-run, unified midpoint label rule)
  if (scrollingUris.size > 0 && cachedGeometries && cachedGeometries.size > 0) {
    return computeElasticScrollGeometries(
      edges,
      cardBoxes,
      edgeStyle,
      scrollingUris,
      cachedGeometries,
      focusedUris,
      draggedEdgeId,
      viewportWorldBottom,
      groupRefsEnabled
    );
  }

  if (edgeStyle === "bezier") {
    return computeBezierGeometriesWithPortSpread(
      edges,
      cardBoxes,
      focusedUris,
      draggedEdgeId,
      viewportWorldBottom,
      groupRefsEnabled
    );
  }

  const results = new Map<string, RoutedEdgeGeometry>();
  const allBoxes = Array.from(cardBoxes.values());
  const cardInteriors: Array<Rect & { uri: string }> = allBoxes.map((b) => ({
    uri: b.uri.toLowerCase(),
    left: b.x + 2,
    right: b.x + b.width - 2,
    top: b.y + 2,
    bottom: b.y + b.height - 2
  }));

  const cardBoundsMap = new Map<string, CardPortBounds>();
  for (const box of allBoxes) {
    cardBoundsMap.set(box.uri.toLowerCase(), getCardPortClampBounds(box));
  }

  // 1a. Compute desired source/target Y and natural predicted sides for Port Spreading
  interface EdgePrep {
    edge: CanvasEdgeModel;
    src: EdgeCardBox;
    dst: EdgeCardBox;
    rawSy: number;
    rawDy: number;
    predSrcSide: "left" | "right";
    predDstSide: "left" | "right";
  }

  const preps: EdgePrep[] = [];
  const portInputs: PortAnchorInput[] = [];

  for (const edge of edges) {
    const src = cardBoxes.get(edge.sourceUri.toLowerCase());
    const dst = cardBoxes.get(edge.targetUri.toLowerCase());
    if (!src || !dst || src === dst) continue;

    const rawSy = computeRawSourceY(src, edge.anchorLine, edge.targetUri);
    const rawDy = computeRawTargetY(dst);
    const { srcSide, dstSide } = predictPrimaryPortSides(src, dst);

    preps.push({ edge, src, dst, rawSy, rawDy, predSrcSide: srcSide, predDstSide: dstSide });
    portInputs.push(
      {
        id: `${edge.id}:src`,
        cardId: src.uri,
        side: srcSide,
        desiredY: rawSy,
        otherEndY: rawDy
      },
      {
        id: `${edge.id}:dst`,
        cardId: dst.uri,
        side: dstSide,
        desiredY: rawDy,
        otherEndY: rawSy
      }
    );
  }

  const initialSpreadY = spreadCardPorts(portInputs, cardBoundsMap);

  // 1b. Collect dynamic port pairs using spread Y coordinates
  const edgeEntries: Array<{
    edge: CanvasEdgeModel;
    src: EdgeCardBox;
    dst: EdgeCardBox;
    rawSy: number;
    rawDy: number;
    pairs: PortPair[];
  }> = [];
  const stubXs: number[] = [];
  const stubYs: number[] = [];

  for (const p of preps) {
    const sy = initialSpreadY.get(`${p.edge.id}:src`) ?? p.rawSy;
    const dy = initialSpreadY.get(`${p.edge.id}:dst`) ?? p.rawDy;
    const pairs = buildDynamicPortPairs(p.src, p.dst, sy, dy);
    for (const pair of pairs) {
      stubXs.push(pair.stubSx, pair.stubDx);
      stubYs.push(pair.sy, pair.dy);
    }
    edgeEntries.push({ edge: p.edge, src: p.src, dst: p.dst, rawSy: p.rawSy, rawDy: p.rawDy, pairs });
  }

  // 2. Build Orthogonal Visibility Grid (xs, ys)
  const { xs, ys } = buildVisibilityGrid(allBoxes, stubXs, stubYs);

  // 3. Route each edge with Direction-Aware A* (strict obstacle-free pass first, +10000 fallback if trapped)
  const rawPaths = new Map<string, { pts: Pt[]; srcSide: "left" | "right"; dstSide: "left" | "right" }>();
  const placedSegments: Array<{ p1: Pt; p2: Pt }> = [];

  for (const { edge, src, dst, pairs } of edgeEntries) {
    let bestPts: Pt[] | null = null;
    let bestPair = pairs[0];
    let bestCost = Infinity;

    // Pass A: strict 100% outside-card OVG
    for (const pair of pairs) {
      const stubPenalty = computeStubInteriorPenalty(pair, cardInteriors, src.uri, dst.uri);
      if (stubPenalty > 0) continue;
      const res = runDirectionAwareAStar(pair, xs, ys, cardInteriors, placedSegments, false);
      if (res && res.cost < bestCost) {
        bestCost = res.cost;
        bestPts = res.pts;
        bestPair = pair;
      }
    }

    // Pass B: fallback allowing card interior traversal with +10000 penalty when cards overlap/trap ports
    if (!bestPts) {
      for (const pair of pairs) {
        const stubPenalty = computeStubInteriorPenalty(pair, cardInteriors, src.uri, dst.uri);
        const res = runDirectionAwareAStar(pair, xs, ys, cardInteriors, placedSegments, true);
        if (res && res.cost + stubPenalty < bestCost) {
          bestCost = res.cost + stubPenalty;
          bestPts = res.pts;
          bestPair = pair;
        }
      }
    }

    if (!bestPts) {
      bestPts = [
        { x: bestPair.sx, y: bestPair.sy },
        { x: bestPair.stubSx, y: bestPair.sy },
        { x: (bestPair.stubSx + bestPair.stubDx) / 2, y: bestPair.sy },
        { x: (bestPair.stubSx + bestPair.stubDx) / 2, y: bestPair.dy },
        { x: bestPair.stubDx, y: bestPair.dy },
        { x: bestPair.dx, y: bestPair.dy }
      ];
    }

    const simplified = simplifyOrthogonalPolyline(bestPts);
    rawPaths.set(edge.id, {
      pts: simplified,
      srcSide: bestPair.srcSide === "left" ? "left" : "right",
      dstSide: bestPair.dstSide === "left" ? "left" : "right"
    });
    for (let i = 0; i < simplified.length - 1; i++) {
      placedSegments.push({ p1: simplified[i], p2: simplified[i + 1] });
    }
  }

  // Reconcile Port Spreading on actual winning sides if A* flipped any predicted side
  const finalPortInputs: PortAnchorInput[] = [];
  for (const entry of edgeEntries) {
    const chosen = rawPaths.get(entry.edge.id);
    if (!chosen) continue;
    finalPortInputs.push(
      {
        id: `${entry.edge.id}:src`,
        cardId: entry.src.uri,
        side: chosen.srcSide,
        desiredY: entry.rawSy,
        otherEndY: entry.rawDy
      },
      {
        id: `${entry.edge.id}:dst`,
        cardId: entry.dst.uri,
        side: chosen.dstSide,
        desiredY: entry.rawDy,
        otherEndY: entry.rawSy
      }
    );
  }
  const finalSpreadY = spreadCardPorts(finalPortInputs, cardBoundsMap);
  for (const entry of edgeEntries) {
    const chosen = rawPaths.get(entry.edge.id);
    if (!chosen) continue;
    const targetSrcY = finalSpreadY.get(`${entry.edge.id}:src`);
    const targetDstY = finalSpreadY.get(`${entry.edge.id}:dst`);
    if (
      typeof targetSrcY === "number" &&
      typeof targetDstY === "number" &&
      (Math.abs(chosen.pts[0].y - targetSrcY) >= 0.5 ||
        Math.abs(chosen.pts[chosen.pts.length - 1].y - targetDstY) >= 0.5)
    ) {
      chosen.pts = slidePolylineEndpoints(
        chosen.pts,
        targetSrcY,
        targetDstY,
        chosen.srcSide,
        chosen.dstSide
      );
    }
  }

  // 4. Left-Edge Channel Routing (Nudging) with card-boundary clamping & 20px stub protection
  applyLeftEdgeChannelNudging(rawPaths, edges, allBoxes);

  // 5. Materialize final polylines (applying user manualOffset before crossing gaps & label placement)
  interface FinalEdgeData {
    edge: CanvasEdgeModel;
    pts: Pt[];
    axis: DragAxis;
    dragIdx: number;
    srcSide: PortSide;
    dstSide: PortSide;
    autoCoord: number;
    appliedCoord: number;
    minCoord: number;
    maxCoord: number;
    isFocused: boolean;
  }

  const finalEdges: FinalEdgeData[] = [];
  const allFinalPolylines = new Map<string, Pt[]>();
  const focusedMap = new Map<string, boolean>();

  for (const { edge } of edgeEntries) {
    const data = rawPaths.get(edge.id);
    if (!data) continue;
    const pts = data.pts;
    const { axis, dragIdx, autoCoord } = findDraggableSegment(pts);
    const { minCoord, maxCoord } = computeDragBounds(pts, dragIdx, axis, data.srcSide, data.dstSide);

    let finalPts = pts;
    let appliedCoord = autoCoord;
    if (typeof edge.manualOffset === "number" && Number.isFinite(edge.manualOffset) && dragIdx >= 1) {
      finalPts = pts.map((p) => ({ ...p }));
      appliedCoord = clamp(autoCoord + edge.manualOffset, minCoord, maxCoord);
      if (axis === "x") {
        finalPts[dragIdx].x = appliedCoord;
        finalPts[dragIdx + 1].x = appliedCoord;
      } else {
        finalPts[dragIdx].y = appliedCoord;
        finalPts[dragIdx + 1].y = appliedCoord;
      }
    }

    const isFocused = isEdgeFocused(edge, focusedUris);
    allFinalPolylines.set(edge.id, finalPts);
    focusedMap.set(edge.id, isFocused);
    finalEdges.push({
      edge,
      pts: finalPts,
      axis,
      dragIdx,
      srcSide: data.srcSide,
      dstSide: data.dstSide,
      autoCoord,
      appliedCoord,
      minCoord,
      maxCoord,
      isFocused
    });
  }

  // 6. Post-processing: Safe rounded corners + 4px flat Crossing Gaps + Smart Label Placement
  const allCrossingsByEdge = computeAllCrossings(finalEdges, allFinalPolylines, focusedMap);
  const placedFocusedLabels: LabelBox[] = [];

  for (const item of finalEdges) {
    const {
      edge,
      pts,
      axis,
      dragIdx,
      srcSide,
      dstSide,
      autoCoord,
      appliedCoord,
      minCoord,
      maxCoord,
      isFocused
    } = item;
    const gapPoints = allCrossingsByEdge.get(edge.id) ?? [];

    const d = buildRoundedOrthogonalPathWithGaps(pts, gapPoints, CORNER_RADIUS);

    const segP1 = pts[dragIdx];
    const segP2 = pts[dragIdx + 1];
    let draggableSegment: DraggableSegment | undefined;
    if (segP1 && segP2 && Math.hypot(segP2.x - segP1.x, segP2.y - segP1.y) >= 8) {
      draggableSegment = { axis, p1: segP1, p2: segP2 };
    }

    const isHighlighted = isFocused || edge.id === draggedEdgeId;
    const effectiveLabel = getEffectiveEdgeLabel(edge, groupRefsEnabled);
    const labelPos = computePolylineLabelPosition(
      pts,
      effectiveLabel,
      isHighlighted ? placedFocusedLabels : [],
      allBoxes,
      viewportWorldBottom
    );
    if (isHighlighted && effectiveLabel) {
      const w = estimateLabelWidth(effectiveLabel);
      placedFocusedLabels.push({ x: labelPos.x - w / 2, y: labelPos.y - LABEL_H / 2, w, h: LABEL_H });
    }

    results.set(edge.id, {
      d,
      midX: labelPos.x,
      midY: labelPos.y,
      points: pts,
      draggableSegment,
      srcSide,
      dstSide,
      autoCoord,
      appliedCoord,
      minCoord,
      maxCoord
    });
  }

  return results;
}

function computeElasticScrollGeometries(
  edges: readonly CanvasEdgeModel[],
  cardBoxes: ReadonlyMap<string, EdgeCardBox>,
  edgeStyle: EdgeStyleMode,
  scrollingUris: ReadonlySet<string>,
  cachedGeometries: ReadonlyMap<string, RoutedEdgeGeometry>,
  focusedUris: ReadonlySet<string>,
  draggedEdgeId?: string,
  viewportWorldBottom?: number,
  groupRefsEnabled = false
): Map<string, RoutedEdgeGeometry> {
  const results = new Map<string, RoutedEdgeGeometry>();
  const allBoxes = Array.from(cardBoxes.values());
  const placedFocusedLabels: LabelBox[] = [];
  const cardBoundsMap = new Map<string, CardPortBounds>();
  for (const box of cardBoxes.values()) {
    cardBoundsMap.set(box.uri.toLowerCase(), getCardPortClampBounds(box));
  }

  // Spread all ports attached to scrolling cards using their locked sides
  const portInputs: PortAnchorInput[] = [];
  for (const edge of edges) {
    const srcLower = edge.sourceUri.toLowerCase();
    const dstLower = edge.targetUri.toLowerCase();
    const src = cardBoxes.get(srcLower);
    const dst = cardBoxes.get(dstLower);
    if (!src || !dst || src === dst) continue;

    const cached = cachedGeometries.get(edge.id);
    if (!cached) continue;

    const touchesScrolling = scrollingUris.has(srcLower) || scrollingUris.has(dstLower);
    if (!touchesScrolling) continue;

    const fallbackSides = predictPrimaryPortSides(src, dst);
    const srcSide: "left" | "right" = cached.srcSide === "left" ? "left" : cached.srcSide === "right" ? "right" : fallbackSides.srcSide;
    const dstSide: "left" | "right" = cached.dstSide === "left" ? "left" : cached.dstSide === "right" ? "right" : fallbackSides.dstSide;

    const oldSrcY = cached.points?.[0]?.y ?? cached.bezier?.[0]?.y ?? computeRawSourceY(src, edge.anchorLine, edge.targetUri);
    const oldDstY =
      cached.points?.[cached.points.length - 1]?.y ??
      cached.bezier?.[3]?.y ??
      computeRawTargetY(dst);

    const desiredSrcY = scrollingUris.has(srcLower)
      ? computeRawSourceY(src, edge.anchorLine, edge.targetUri)
      : oldSrcY;
    const desiredDstY = scrollingUris.has(dstLower) ? computeRawTargetY(dst) : oldDstY;

    if (scrollingUris.has(srcLower)) {
      portInputs.push({
        id: `${edge.id}:src`,
        cardId: src.uri,
        side: srcSide,
        desiredY: desiredSrcY,
        otherEndY: desiredDstY
      });
    }
    if (scrollingUris.has(dstLower)) {
      portInputs.push({
        id: `${edge.id}:dst`,
        cardId: dst.uri,
        side: dstSide,
        desiredY: desiredDstY,
        otherEndY: desiredSrcY
      });
    }
  }

  const spreadY = spreadCardPorts(portInputs, cardBoundsMap);

  for (const edge of edges) {
    const srcLower = edge.sourceUri.toLowerCase();
    const dstLower = edge.targetUri.toLowerCase();
    const src = cardBoxes.get(srcLower);
    const dst = cardBoxes.get(dstLower);
    if (!src || !dst || src === dst) continue;

    const cached = cachedGeometries.get(edge.id);
    const touchesScrolling = scrollingUris.has(srcLower) || scrollingUris.has(dstLower);

    if (!touchesScrolling && cached) {
      results.set(edge.id, cached);
      continue;
    }

    if (!cached) {
      results.set(edge.id, computeFastPreviewForEdge(edge, src, dst, edgeStyle));
      continue;
    }

    if (edgeStyle === "bezier" && cached.bezier) {
      const [p0, p1, p2, p3] = cached.bezier;
      const newSrcY = scrollingUris.has(srcLower) ? (spreadY.get(`${edge.id}:src`) ?? p0.y) : p0.y;
      const newDstY = scrollingUris.has(dstLower) ? (spreadY.get(`${edge.id}:dst`) ?? p3.y) : p3.y;
      const np0 = { x: p0.x, y: newSrcY };
      const np1 = { x: p1.x, y: newSrcY };
      const np2 = { x: p2.x, y: newDstY };
      const np3 = { x: p3.x, y: newDstY };
      const nextBezier: [Pt, Pt, Pt, Pt] = [np0, np1, np2, np3];
      const isHighlighted = isEdgeFocused(edge, focusedUris) || edge.id === draggedEdgeId;
      const effectiveLabel = getEffectiveEdgeLabel(edge, groupRefsEnabled);
      const labelPos = computeBezierLabelPosition(
        nextBezier,
        effectiveLabel,
        isHighlighted ? placedFocusedLabels : [],
        allBoxes,
        viewportWorldBottom
      );
      if (isHighlighted && effectiveLabel) {
        const w = estimateLabelWidth(effectiveLabel);
        placedFocusedLabels.push({ x: labelPos.x - w / 2, y: labelPos.y - LABEL_H / 2, w, h: LABEL_H });
      }
      results.set(edge.id, {
        ...cached,
        d: `M ${np0.x} ${np0.y} C ${np1.x} ${np1.y}, ${np2.x} ${np2.y}, ${np3.x} ${np3.y}`,
        midX: labelPos.x,
        midY: labelPos.y,
        bezier: nextBezier
      });
      continue;
    }

    const oldPts = cached.points;
    if (!oldPts || oldPts.length < 2) {
      results.set(edge.id, cached);
      continue;
    }

    const oldSrcY = oldPts[0].y;
    const oldDstY = oldPts[oldPts.length - 1].y;
    const newSrcY = scrollingUris.has(srcLower) ? (spreadY.get(`${edge.id}:src`) ?? oldSrcY) : oldSrcY;
    const newDstY = scrollingUris.has(dstLower) ? (spreadY.get(`${edge.id}:dst`) ?? oldDstY) : oldDstY;

    const nextPts = slidePolylineEndpoints(
      oldPts,
      newSrcY,
      newDstY,
      cached.srcSide ?? "right",
      cached.dstSide ?? "left"
    );
    const { axis, dragIdx } = findDraggableSegment(nextPts);
    const segP1 = nextPts[dragIdx];
    const segP2 = nextPts[dragIdx + 1];
    const draggableSegment: DraggableSegment | undefined =
      segP1 && segP2 && Math.hypot(segP2.x - segP1.x, segP2.y - segP1.y) >= 8
        ? { axis, p1: segP1, p2: segP2 }
        : cached.draggableSegment;

    const isHighlighted = isEdgeFocused(edge, focusedUris) || edge.id === draggedEdgeId;
    const effectiveLabel = getEffectiveEdgeLabel(edge, groupRefsEnabled);
    const labelPos = computePolylineLabelPosition(
      nextPts,
      effectiveLabel,
      isHighlighted ? placedFocusedLabels : [],
      allBoxes,
      viewportWorldBottom
    );
    if (isHighlighted && effectiveLabel) {
      const w = estimateLabelWidth(effectiveLabel);
      placedFocusedLabels.push({ x: labelPos.x - w / 2, y: labelPos.y - LABEL_H / 2, w, h: LABEL_H });
    }

    results.set(edge.id, {
      ...cached,
      d: buildRoundedOrthogonalPath(nextPts, CORNER_RADIUS),
      midX: labelPos.x,
      midY: labelPos.y,
      points: nextPts,
      draggableSegment,
      autoCoord: cached.autoCoord
    });
  }

  return results;
}

function slidePolylineEndpoints(
  pts: readonly Pt[],
  newSrcY: number,
  newDstY: number,
  srcSide: PortSide,
  dstSide: PortSide
): Pt[] {
  const next = pts.map((p) => ({ ...p }));
  const n = next.length;

  // Straight 2-point horizontal wire without adjacent vertical segment: split 1 clean bend along stub
  if (n === 2) {
    if (Math.abs(newSrcY - newDstY) < 0.5) {
      next[0].y = newSrcY;
      next[1].y = newDstY;
      return next;
    }
    const p0 = next[0];
    const p1 = next[1];
    const midX =
      srcSide === "right" && dstSide === "left"
        ? clamp(p0.x + STUB_LEN, p0.x + 8, (p0.x + p1.x) / 2)
        : srcSide === "left" && dstSide === "right"
          ? clamp(p0.x - STUB_LEN, (p0.x + p1.x) / 2, p0.x - 8)
          : (p0.x + p1.x) / 2;
    return [
      { x: p0.x, y: newSrcY },
      { x: midX, y: newSrcY },
      { x: midX, y: newDstY },
      { x: p1.x, y: newDstY }
    ];
  }

  // Slide horizontal stub at source endpoint while locking corridor X
  if (Math.abs(next[0].y - next[1].y) < 0.5) {
    next[0].y = newSrcY;
    next[1].y = newSrcY;
  } else {
    next[0].y = newSrcY;
  }

  // Slide horizontal stub at target endpoint while locking corridor X
  if (Math.abs(next[n - 1].y - next[n - 2].y) < 0.5) {
    next[n - 1].y = newDstY;
    next[n - 2].y = newDstY;
  } else {
    next[n - 1].y = newDstY;
  }

  return next;
}

function computeRawSourceY(
  src: EdgeCardBox,
  anchorLine: number | undefined,
  targetUri?: string
): number {
  const bounds = getCardPortClampBounds(src);
  const lineY =
    typeof anchorLine === "number"
      ? src.getLineAnchorY(anchorLine)
      : targetUri
        ? (src.getMemberAnchorY?.(targetUri) ?? null)
        : null;
  if (lineY !== null) {
    return clamp(lineY, bounds.minY, bounds.maxY);
  }
  return clamp(src.y + src.height / 2, bounds.minY, bounds.maxY);
}

function computeRawTargetY(dst: EdgeCardBox): number {
  const bounds = getCardPortClampBounds(dst);
  return clamp(dst.y + Math.min(42, dst.height / 2), bounds.minY, bounds.maxY);
}

function predictPrimaryPortSides(
  src: EdgeCardBox,
  dst: EdgeCardBox
): { srcSide: "left" | "right"; dstSide: "left" | "right" } {
  const srcLeft = src.x;
  const srcRight = src.x + src.width;
  const dstLeft = dst.x;
  const dstRight = dst.x + dst.width;
  if (dstLeft >= srcRight + 40) return { srcSide: "right", dstSide: "left" };
  if (srcLeft >= dstRight + 40) return { srcSide: "left", dstSide: "right" };
  // For stacked cards, prefer side with smaller outward reach
  const rightCost = Math.abs(srcRight - dstRight);
  const leftCost = Math.abs(srcLeft - dstLeft);
  return leftCost <= rightCost
    ? { srcSide: "left", dstSide: "left" }
    : { srcSide: "right", dstSide: "right" };
}

function computeBezierGeometriesWithPortSpread(
  edges: readonly CanvasEdgeModel[],
  cardBoxes: ReadonlyMap<string, EdgeCardBox>,
  focusedUris: ReadonlySet<string>,
  draggedEdgeId?: string,
  viewportWorldBottom?: number,
  groupRefsEnabled = false
): Map<string, RoutedEdgeGeometry> {
  const results = new Map<string, RoutedEdgeGeometry>();
  const allBoxes = Array.from(cardBoxes.values());
  const placedFocusedLabels: LabelBox[] = [];
  const cardBoundsMap = new Map<string, CardPortBounds>();
  for (const box of cardBoxes.values()) {
    cardBoundsMap.set(box.uri.toLowerCase(), getCardPortClampBounds(box));
  }

  const portInputs: PortAnchorInput[] = [];
  const items: Array<{
    edge: CanvasEdgeModel;
    src: EdgeCardBox;
    dst: EdgeCardBox;
    srcSide: "left" | "right";
    dstSide: "left" | "right";
    rawSy: number;
    rawDy: number;
  }> = [];

  for (const edge of edges) {
    const src = cardBoxes.get(edge.sourceUri.toLowerCase());
    const dst = cardBoxes.get(edge.targetUri.toLowerCase());
    if (!src || !dst || src === dst) continue;
    const rawSy = computeRawSourceY(src, edge.anchorLine, edge.targetUri);
    const rawDy = computeRawTargetY(dst);
    const { srcSide, dstSide } = predictPrimaryPortSides(src, dst);
    items.push({ edge, src, dst, srcSide, dstSide, rawSy, rawDy });
    portInputs.push(
      { id: `${edge.id}:src`, cardId: src.uri, side: srcSide, desiredY: rawSy, otherEndY: rawDy },
      { id: `${edge.id}:dst`, cardId: dst.uri, side: dstSide, desiredY: rawDy, otherEndY: rawSy }
    );
  }

  const spreadY = spreadCardPorts(portInputs, cardBoundsMap);
  for (const it of items) {
    const sy = spreadY.get(`${it.edge.id}:src`) ?? it.rawSy;
    const dy = spreadY.get(`${it.edge.id}:dst`) ?? it.rawDy;
    const sx = it.srcSide === "right" ? it.src.x + it.src.width : it.src.x;
    const dx = it.dstSide === "right" ? it.dst.x + it.dst.width : it.dst.x;
    const { d, bezier } = buildHorizontalBezier(sx, sy, dx, dy, it.srcSide, it.dstSide);
    const isHighlighted = isEdgeFocused(it.edge, focusedUris) || it.edge.id === draggedEdgeId;
    const effectiveLabel = getEffectiveEdgeLabel(it.edge, groupRefsEnabled);
    const labelPos = computeBezierLabelPosition(
      bezier,
      effectiveLabel,
      isHighlighted ? placedFocusedLabels : [],
      allBoxes,
      viewportWorldBottom
    );
    if (isHighlighted && effectiveLabel) {
      const w = estimateLabelWidth(effectiveLabel);
      placedFocusedLabels.push({ x: labelPos.x - w / 2, y: labelPos.y - LABEL_H / 2, w, h: LABEL_H });
    }
    results.set(it.edge.id, {
      d,
      midX: labelPos.x,
      midY: labelPos.y,
      bezier,
      srcSide: it.srcSide,
      dstSide: it.dstSide,
      autoCoord: (sx + dx) / 2,
      appliedCoord: (sx + dx) / 2,
      minCoord: -Infinity,
      maxCoord: Infinity
    });
  }

  return results;
}

function isEdgeFocused(edge: CanvasEdgeModel, focusedUris: ReadonlySet<string>): boolean {
  const srcLower = edge.sourceUri.toLowerCase();
  const dstLower = edge.targetUri.toLowerCase();
  return focusedUris.size === 1
    ? focusedUris.has(srcLower) || focusedUris.has(dstLower)
    : focusedUris.size > 1 && focusedUris.has(srcLower) && focusedUris.has(dstLower);
}

function buildDynamicPortPairs(src: EdgeCardBox, dst: EdgeCardBox, sy: number, dy: number): PortPair[] {
  const srcLeft = src.x;
  const srcRight = src.x + src.width;
  const dstLeft = dst.x;
  const dstRight = dst.x + dst.width;

  const gapRightToLeft = dstLeft - srcRight;
  const gapLeftToRight = srcLeft - dstRight;

  // Horizontally separated (gapX >= 40px): strongly prefer opposite sides
  if (gapRightToLeft >= 40) {
    return [
      {
        srcSide: "right",
        dstSide: "left",
        sx: srcRight,
        sy,
        stubSx: srcRight + STUB_LEN,
        dx: dstLeft,
        dy,
        stubDx: dstLeft - STUB_LEN
      }
    ];
  }
  if (gapLeftToRight >= 40) {
    return [
      {
        srcSide: "left",
        dstSide: "right",
        sx: srcLeft,
        sy,
        stubSx: srcLeft - STUB_LEN,
        dx: dstRight,
        dy,
        stubDx: dstRight + STUB_LEN
      }
    ];
  }

  // Vertically stacked or narrow horizontal gap: evaluate both same-side corridors
  const pairs: PortPair[] = [
    {
      srcSide: "right",
      dstSide: "right",
      sx: srcRight,
      sy,
      stubSx: srcRight + STUB_LEN,
      dx: dstRight,
      dy,
      stubDx: dstRight + STUB_LEN
    },
    {
      srcSide: "left",
      dstSide: "left",
      sx: srcLeft,
      sy,
      stubSx: srcLeft - STUB_LEN,
      dx: dstLeft,
      dy,
      stubDx: dstLeft - STUB_LEN
    }
  ];

  // If there is a narrow non-overlapping gap (16..39px), also let A* consider direct opposite entry
  if (gapRightToLeft >= 16) {
    const midX = Math.round((srcRight + dstLeft) / 2);
    pairs.push({
      srcSide: "right",
      dstSide: "left",
      sx: srcRight,
      sy,
      stubSx: midX,
      dx: dstLeft,
      dy,
      stubDx: midX
    });
  } else if (gapLeftToRight >= 16) {
    const midX = Math.round((dstRight + srcLeft) / 2);
    pairs.push({
      srcSide: "left",
      dstSide: "right",
      sx: srcLeft,
      sy,
      stubSx: midX,
      dx: dstRight,
      dy,
      stubDx: midX
    });
  }

  return pairs;
}

function buildVisibilityGrid(
  boxes: readonly EdgeCardBox[],
  stubXs: readonly number[],
  stubYs: readonly number[]
): { xs: number[]; ys: number[] } {
  const xSet = new Set<number>(stubXs.map((v) => Math.round(v)));
  const ySet = new Set<number>(stubYs.map((v) => Math.round(v)));

  for (const b of boxes) {
    xSet.add(Math.round(b.x - MARGIN));
    xSet.add(Math.round(b.x + b.width + MARGIN));
    ySet.add(Math.round(b.y - MARGIN));
    ySet.add(Math.round(b.y + b.height + MARGIN));
  }

  // Centerlines of empty horizontal & vertical corridors between adjacent cards
  const sortedX = [...boxes].sort((a, b) => a.x - b.x);
  for (let i = 0; i < sortedX.length; i++) {
    const rightA = sortedX[i].x + sortedX[i].width;
    let nearestLeftB = Infinity;
    for (let j = i + 1; j < sortedX.length; j++) {
      if (sortedX[j].x > rightA + 8 && sortedX[j].x < nearestLeftB) {
        nearestLeftB = sortedX[j].x;
      }
    }
    if (Number.isFinite(nearestLeftB)) {
      xSet.add(Math.round((rightA + nearestLeftB) / 2));
    }
  }

  const sortedY = [...boxes].sort((a, b) => a.y - b.y);
  for (let i = 0; i < sortedY.length; i++) {
    const bottomA = sortedY[i].y + sortedY[i].height;
    let nearestTopB = Infinity;
    for (let j = i + 1; j < sortedY.length; j++) {
      if (sortedY[j].y > bottomA + 8 && sortedY[j].y < nearestTopB) {
        nearestTopB = sortedY[j].y;
      }
    }
    if (Number.isFinite(nearestTopB)) {
      ySet.add(Math.round((bottomA + nearestTopB) / 2));
    }
  }

  return {
    xs: Array.from(xSet).sort((a, b) => a - b),
    ys: Array.from(ySet).sort((a, b) => a - b)
  };
}

function computeStubInteriorPenalty(
  pair: PortPair,
  cardInteriors: ReadonlyArray<Rect & { uri: string }>,
  srcUri: string,
  dstUri: string
): number {
  const srcLower = srcUri.toLowerCase();
  const dstLower = dstUri.toLowerCase();
  const s0: Pt = { x: pair.sx, y: pair.sy };
  const s1: Pt = { x: pair.stubSx, y: pair.sy };
  const d0: Pt = { x: pair.stubDx, y: pair.dy };
  const d1: Pt = { x: pair.dx, y: pair.dy };

  let penalty = 0;
  for (const box of cardInteriors) {
    if (box.uri !== srcLower && segmentIntersectsRect(s0, s1, box)) {
      penalty += 10000;
    }
    if (box.uri !== dstLower && segmentIntersectsRect(d0, d1, box)) {
      penalty += 10000;
    }
  }
  return penalty;
}

interface HeapNode {
  ix: number;
  iy: number;
  dir: 0 | 1 | 2;
  g: number;
  f: number;
}

class MinHeap {
  private readonly items: HeapNode[] = [];

  get length(): number {
    return this.items.length;
  }

  push(node: HeapNode): void {
    this.items.push(node);
    this.bubbleUp(this.items.length - 1);
  }

  pop(): HeapNode | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.items[idx].f >= this.items[parent].f) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[parent];
      this.items[parent] = tmp;
      idx = parent;
    }
  }

  private sinkDown(idx: number): void {
    const n = this.items.length;
    while (true) {
      let smallest = idx;
      const left = (idx << 1) + 1;
      const right = left + 1;
      if (left < n && this.items[left].f < this.items[smallest].f) smallest = left;
      if (right < n && this.items[right].f < this.items[smallest].f) smallest = right;
      if (smallest === idx) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[smallest];
      this.items[smallest] = tmp;
      idx = smallest;
    }
  }
}

function runDirectionAwareAStar(
  pair: PortPair,
  xs: readonly number[],
  ys: readonly number[],
  cardInteriors: ReadonlyArray<Rect & { uri: string }>,
  placedSegments: ReadonlyArray<{ p1: Pt; p2: Pt }>,
  allowInteriorFallback: boolean
): { pts: Pt[]; cost: number } | null {
  const startIx = findNearestIndex(xs, Math.round(pair.stubSx));
  const startIy = findNearestIndex(ys, Math.round(pair.sy));
  const goalIx = findNearestIndex(xs, Math.round(pair.stubDx));
  const goalIy = findNearestIndex(ys, Math.round(pair.dy));

  const cols = xs.length;
  const rows = ys.length;
  if (cols === 0 || rows === 0) return null;

  type Dir = 0 | 1 | 2; // 0: NONE, 1: H, 2: V
  const stateKey = (ix: number, iy: number, d: Dir) => (iy * cols + ix) * 3 + d;

  const gScore = new Map<number, number>();
  const parent = new Map<number, number>();
  const open = new MinHeap();

  // Exit port stub enters grid horizontally (dir = 1 = H)
  const startK = stateKey(startIx, startIy, 1);
  const initialStubDist = Math.abs(pair.stubSx - pair.sx);
  gScore.set(startK, initialStubDist);
  open.push({
    ix: startIx,
    iy: startIy,
    dir: 1,
    g: initialStubDist,
    f: initialStubDist + Math.abs(xs[goalIx] - xs[startIx]) + Math.abs(ys[goalIy] - ys[startIy])
  });

  const dirs: Array<[number, number, Dir]> = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 2],
    [0, -1, 2]
  ];

  let iterations = 0;
  const maxIterations = 8000;
  let bestGoalKey: number | null = null;
  let bestGoalTotalCost = Infinity;
  const pairMidX = (pair.stubSx + pair.stubDx) / 2;

  while (open.length > 0 && iterations++ < maxIterations) {
    const curr = open.pop()!;
    const currK = stateKey(curr.ix, curr.iy, curr.dir);
    if (curr.g > (gScore.get(currK) ?? Infinity)) continue;
    if (curr.f >= bestGoalTotalCost) break;

    if (curr.ix === goalIx && curr.iy === goalIy) {
      // Entering destination horizontally adds a 90° bend if arriving vertically
      const arrivalBend = curr.dir === 2 ? 80 : 0;
      const finalStubDist = Math.abs(pair.dx - pair.stubDx);
      const totalCost = curr.g + arrivalBend + finalStubDist;
      if (totalCost < bestGoalTotalCost) {
        bestGoalTotalCost = totalCost;
        bestGoalKey = currK;
      }
      continue;
    }

    for (const [dxIdx, dyIdx, nextDir] of dirs) {
      const nix = curr.ix + dxIdx;
      const niy = curr.iy + dyIdx;
      if (nix < 0 || nix >= cols || niy < 0 || niy >= rows) continue;

      const p1 = { x: xs[curr.ix], y: ys[curr.iy] };
      const p2 = { x: xs[nix], y: ys[niy] };

      let interiorHits = 0;
      for (const box of cardInteriors) {
        if (segmentIntersectsRect(p1, p2, box)) {
          interiorHits++;
          if (!allowInteriorFallback) break;
        }
      }
      if (interiorHits > 0 && !allowInteriorFallback) {
        continue;
      }

      const dist = Math.abs(p2.x - p1.x) + Math.abs(p2.y - p1.y);
      const bend = curr.dir !== 0 && curr.dir !== nextDir ? 80 : 0;

      let crossings = 0;
      let overlap = 0;
      for (const seg of placedSegments) {
        if (segmentsCrossOrthogonally(p1, p2, seg.p1, seg.p2)) {
          crossings++;
        } else if (segmentsOverlapCollinear(p1, p2, seg.p1, seg.p2)) {
          overlap++;
        }
      }

      const centerBias = nextDir === 2 ? 0.08 * Math.abs(p2.x - pairMidX) : 0;

      const stepCost =
        dist + bend + crossings * 400 + overlap * 2 + centerBias + interiorHits * 10000;
      const nextG = curr.g + stepCost;
      const nk = stateKey(nix, niy, nextDir);

      if (nextG < (gScore.get(nk) ?? Infinity)) {
        gScore.set(nk, nextG);
        parent.set(nk, currK);
        const h = Math.abs(xs[goalIx] - xs[nix]) + Math.abs(ys[goalIy] - ys[niy]);
        open.push({ ix: nix, iy: niy, dir: nextDir, g: nextG, f: nextG + h });
      }
    }
  }

  if (bestGoalKey === null) return null;

  const pathPts: Pt[] = [];
  let trace: number | undefined = bestGoalKey;
  while (trace !== undefined) {
    const nodeIdx = Math.floor(trace / 3);
    const ix = nodeIdx % cols;
    const iy = Math.floor(nodeIdx / cols);
    pathPts.push({ x: xs[ix], y: ys[iy] });
    trace = parent.get(trace);
  }
  pathPts.reverse();

  return {
    pts: [{ x: pair.sx, y: pair.sy }, ...pathPts, { x: pair.dx, y: pair.dy }],
    cost: bestGoalTotalCost
  };
}

function applyLeftEdgeChannelNudging(
  rawPaths: Map<string, { pts: Pt[]; srcSide: PortSide; dstSide: PortSide }>,
  edges: readonly CanvasEdgeModel[],
  boxes: readonly EdgeCardBox[]
): void {
  interface ChannelSeg {
    edgeId: string;
    segIdx: number;
    axis: DragAxis;
    coord: number;
    spanMin: number;
    spanMax: number;
    minSafeCoord: number;
    maxSafeCoord: number;
  }

  const allSegs: ChannelSeg[] = [];
  const edgeMap = new Map(edges.map((e) => [e.id, e]));

  for (const [edgeId, data] of rawPaths) {
    const edge = edgeMap.get(edgeId);
    if (edge && typeof edge.manualOffset === "number" && Number.isFinite(edge.manualOffset)) {
      continue;
    }
    const pts = data.pts;
    for (let i = 1; i < pts.length - 2; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const isVert = Math.abs(a.x - b.x) < 0.5;
      const isHoriz = Math.abs(a.y - b.y) < 0.5;
      if (!isVert && !isHoriz) continue;
      const axis: DragAxis = isVert ? "x" : "y";
      const coord = Math.round(isVert ? a.x : a.y);
      const spanMin = isVert ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
      const spanMax = isVert ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
      if (spanMax - spanMin < 1) continue;

      const stubBounds = computeDragBounds(pts, i, axis, data.srcSide, data.dstSide);
      const cardBounds = computeCardCorridorBounds(axis, coord, spanMin, spanMax, boxes);

      allSegs.push({
        edgeId,
        segIdx: i,
        axis,
        coord,
        spanMin,
        spanMax,
        minSafeCoord: Math.max(stubBounds.minCoord, cardBounds.minCoord),
        maxSafeCoord: Math.min(stubBounds.maxCoord, cardBounds.maxCoord)
      });
    }
  }

  // Group collinear segments sharing the same channel axis & nearby coordinate (within 6px)
  const channels: ChannelSeg[][] = [];
  const byAxis: Record<DragAxis, ChannelSeg[]> = { x: [], y: [] };
  for (const s of allSegs) byAxis[s.axis].push(s);

  for (const axis of ["x", "y"] as const) {
    const list = byAxis[axis].sort((a, b) => a.coord - b.coord || a.spanMin - b.spanMin);
    let curr: ChannelSeg[] = [];
    let currCoord = -Infinity;
    for (const seg of list) {
      if (curr.length === 0 || Math.abs(seg.coord - currCoord) <= 6) {
        curr.push(seg);
        if (curr.length === 1) currCoord = seg.coord;
      } else {
        channels.push(curr);
        curr = [seg];
        currCoord = seg.coord;
      }
    }
    if (curr.length > 0) channels.push(curr);
  }

  for (const segs of channels) {
    if (segs.length <= 1) continue;
    // Left-Edge algorithm: sort by [spanMin, spanMax] ascending
    segs.sort(
      (a, b) => a.spanMin - b.spanMin || a.spanMax - b.spanMax || a.edgeId.localeCompare(b.edgeId)
    );

    const laneEnds: number[] = [];
    const assignedLane: number[] = [];
    for (const s of segs) {
      let laneIdx = laneEnds.findIndex((end) => end + 8 <= s.spanMin);
      if (laneIdx < 0) {
        laneIdx = laneEnds.length;
        laneEnds.push(s.spanMax);
      } else {
        laneEnds[laneIdx] = s.spanMax;
      }
      assignedLane.push(laneIdx);
    }

    const n = laneEnds.length;
    if (n <= 1) continue;

    const centerCoord = segs.reduce((acc, s) => acc + s.coord, 0) / segs.length;
    let safeMin = -Infinity;
    let safeMax = Infinity;
    for (const s of segs) {
      safeMin = Math.max(safeMin, s.minSafeCoord);
      safeMax = Math.min(safeMax, s.maxSafeCoord);
    }

    let spacing = LANE_SPACING;
    if (Number.isFinite(safeMin) && Number.isFinite(safeMax) && safeMax > safeMin) {
      const maxSpan = safeMax - safeMin;
      spacing = Math.min(LANE_SPACING, maxSpan / Math.max(1, n - 1));
    }

    const totalSpread = (n - 1) * spacing;
    let originCenter = centerCoord;
    if (Number.isFinite(safeMin) && originCenter - totalSpread / 2 < safeMin) {
      originCenter = safeMin + totalSpread / 2;
    }
    if (Number.isFinite(safeMax) && originCenter + totalSpread / 2 > safeMax) {
      originCenter = safeMax - totalSpread / 2;
    }

    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const targetCoord = Math.round(
        clamp(
          originCenter + (assignedLane[i] - (n - 1) / 2) * spacing,
          s.minSafeCoord <= s.maxSafeCoord ? s.minSafeCoord : -Infinity,
          s.minSafeCoord <= s.maxSafeCoord ? s.maxSafeCoord : Infinity
        )
      );
      const pts = rawPaths.get(s.edgeId)?.pts;
      if (!pts) continue;
      if (s.axis === "x") {
        pts[s.segIdx].x = targetCoord;
        pts[s.segIdx + 1].x = targetCoord;
      } else {
        pts[s.segIdx].y = targetCoord;
        pts[s.segIdx + 1].y = targetCoord;
      }
    }
  }
}

function computeCardCorridorBounds(
  axis: DragAxis,
  coord: number,
  spanMin: number,
  spanMax: number,
  boxes: readonly EdgeCardBox[]
): { minCoord: number; maxCoord: number } {
  let minCoord = -Infinity;
  let maxCoord = Infinity;

  for (const b of boxes) {
    if (axis === "x") {
      if (b.y + b.height < spanMin - 2 || b.y > spanMax + 2) continue;
      const rightEdge = b.x + b.width + CARD_CLEARANCE;
      const leftEdge = b.x - CARD_CLEARANCE;
      if (rightEdge <= coord + 2) {
        minCoord = Math.max(minCoord, rightEdge);
      } else if (leftEdge >= coord - 2) {
        maxCoord = Math.min(maxCoord, leftEdge);
      }
    } else {
      if (b.x + b.width < spanMin - 2 || b.x > spanMax + 2) continue;
      const bottomEdge = b.y + b.height + CARD_CLEARANCE;
      const topEdge = b.y - CARD_CLEARANCE;
      if (bottomEdge <= coord + 2) {
        minCoord = Math.max(minCoord, bottomEdge);
      } else if (topEdge >= coord - 2) {
        maxCoord = Math.min(maxCoord, topEdge);
      }
    }
  }

  return { minCoord, maxCoord };
}

function computeDragBounds(
  pts: readonly Pt[],
  segIdx: number,
  axis: DragAxis,
  srcSide: PortSide,
  dstSide: PortSide
): { minCoord: number; maxCoord: number } {
  let minCoord = -Infinity;
  let maxCoord = Infinity;
  if (axis !== "x" || pts.length < 4) return { minCoord, maxCoord };

  const startX = pts[0].x;
  const endX = pts[pts.length - 1].x;

  if (segIdx === 1) {
    if (srcSide === "right") {
      minCoord = Math.max(minCoord, startX + STUB_LEN);
    } else if (srcSide === "left") {
      maxCoord = Math.min(maxCoord, startX - STUB_LEN);
    }
  }
  if (segIdx === pts.length - 3) {
    if (dstSide === "left") {
      maxCoord = Math.min(maxCoord, endX - STUB_LEN);
    } else if (dstSide === "right") {
      minCoord = Math.max(minCoord, endX + STUB_LEN);
    }
  }

  if (minCoord > maxCoord) {
    const mid = (startX + endX) / 2;
    return { minCoord: mid, maxCoord: mid };
  }
  return { minCoord, maxCoord };
}

interface CrossingGap {
  segIdx: number;
  t: number;
  x: number;
  y: number;
}

function computeAllCrossings(
  finalEdges: ReadonlyArray<{ edge: CanvasEdgeModel; pts: Pt[]; isFocused: boolean }>,
  allPolylines: ReadonlyMap<string, Pt[]>,
  focusedMap: ReadonlyMap<string, boolean>
): Map<string, CrossingGap[]> {
  const result = new Map<string, CrossingGap[]>();

  for (const { edge, pts, isFocused } of finalEdges) {
    const gaps: CrossingGap[] = [];

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const isHoriz = Math.abs(a.y - b.y) < 0.5;
      const isVert = Math.abs(a.x - b.x) < 0.5;
      if (!isHoriz && !isVert) continue;

      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < CROSSING_GAP * 3) continue;

      for (const [otherId, otherPts] of allPolylines) {
        if (otherId === edge.id) continue;
        const otherFocused = focusedMap.get(otherId) ?? false;

        for (let j = 0; j < otherPts.length - 1; j++) {
          const c = otherPts[j];
          const d = otherPts[j + 1];
          const otherHoriz = Math.abs(c.y - d.y) < 0.5;
          const otherVert = Math.abs(c.x - d.x) < 0.5;
          if (isHoriz === otherHoriz || (!otherHoriz && !otherVert)) continue;

          const crossX = isVert ? a.x : c.x;
          const crossY = isHoriz ? a.y : c.y;

          const withinSelf = isHoriz
            ? crossX > Math.min(a.x, b.x) + CROSSING_GAP * 2 &&
              crossX < Math.max(a.x, b.x) - CROSSING_GAP * 2
            : crossY > Math.min(a.y, b.y) + CROSSING_GAP * 2 &&
              crossY < Math.max(a.y, b.y) - CROSSING_GAP * 2;
          const withinOther = otherHoriz
            ? crossX > Math.min(c.x, d.x) + 2 && crossX < Math.max(c.x, d.x) - 2
            : crossY > Math.min(c.y, d.y) + 2 && crossY < Math.max(c.y, d.y) - 2;

          if (!withinSelf || !withinOther) continue;

          const shouldYield = (!isFocused && otherFocused) || (!isFocused && !otherFocused && isHoriz);
          if (shouldYield) {
            const distFromA = Math.hypot(crossX - a.x, crossY - a.y);
            gaps.push({
              segIdx: i,
              t: distFromA / segLen,
              x: crossX,
              y: crossY
            });
          }
        }
      }
    }

    result.set(edge.id, gaps);
  }

  return result;
}

export function buildRoundedOrthogonalPathWithGaps(
  pts: readonly Pt[],
  gaps: readonly CrossingGap[],
  radius = CORNER_RADIUS
): string {
  if (pts.length < 2) return "";
  if (gaps.length === 0) {
    return buildRoundedOrthogonalPath(pts as Pt[], radius);
  }

  const cornerRadii: number[] = new Array(pts.length).fill(0);
  for (let i = 1; i < pts.length - 1; i++) {
    const len1 = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    const len2 = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    cornerRadii[i] = r >= 1 ? r : 0;
  }

  let d = `M ${pts[0].x} ${pts[0].y}`;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len = Math.hypot(vx, vy);
    if (len < 0.01) continue;
    const ux = vx / len;
    const uy = vy / len;

    const rStart = cornerRadii[i];
    const rEnd = cornerRadii[i + 1];

    const segGaps = gaps
      .filter((g) => g.segIdx === i)
      .sort((g1, g2) => g1.t - g2.t);

    let cursorDist = rStart;
    for (const g of segGaps) {
      const gDist = g.t * len;
      const before = gDist - CROSSING_GAP;
      const after = gDist + CROSSING_GAP;
      if (before <= cursorDist || after >= len - rEnd) continue;
      d += ` L ${a.x + ux * before} ${a.y + uy * before} M ${a.x + ux * after} ${a.y + uy * after}`;
      cursorDist = after;
    }

    if (rEnd > 0) {
      const next = pts[i + 2];
      const nLen = Math.hypot(next.x - b.x, next.y - b.y);
      const nux = (next.x - b.x) / nLen;
      const nuy = (next.y - b.y) / nLen;
      const ax = b.x - ux * rEnd;
      const ay = b.y - uy * rEnd;
      const bx = b.x + nux * rEnd;
      const by = b.y + nuy * rEnd;
      d += ` L ${ax} ${ay} Q ${b.x} ${b.y} ${bx} ${by}`;
    } else {
      d += ` L ${b.x} ${b.y}`;
    }
  }

  return d;
}

const LABEL_H = 18;
const CORNER_PAD = 4;
const LABEL_ARC_OFFSETS = [24, -24, 48, -48, 72, -72, 96, -96];
const LABEL_Y_NUDGES = [22, -22, 44, -44];

function getEffectiveEdgeLabel(
  edge: CanvasEdgeModel,
  groupRefsEnabled: boolean
): string | undefined {
  if (!edge.label) return undefined;
  const shortLabel = edge.label.length > 28 ? edge.label.slice(0, 27) + "…" : edge.label;
  const isInheritance = edge.edgeKind === "extends" || edge.edgeKind === "implements";
  const occCount = edge.occurrences?.length ?? 0;
  if (groupRefsEnabled && !isInheritance && occCount > 1) {
    return `${shortLabel} (+${occCount - 1})`;
  }
  return shortLabel;
}

function estimateLabelWidth(label: string | undefined): number {
  return Math.max(36, (label ?? "").length * 6.5 + 14);
}

function scoreLabelCandidate(
  cx: number,
  cy: number,
  w: number,
  placedLabels: ReadonlyArray<LabelBox>,
  boxes: readonly EdgeCardBox[],
  viewportWorldBottom?: number,
  corners: readonly Pt[] = []
): { clear: boolean; penalty: number } {
  const left = cx - w / 2;
  const right = cx + w / 2;
  const top = cy - LABEL_H / 2;
  const bottom = cy + LABEL_H / 2;

  const hitsCard = boxes.some(
    (b) => right > b.x && left < b.x + b.width && bottom > b.y && top < b.y + b.height
  );
  const hitsLabel = placedLabels.some(
    (l) => right + 4 > l.x && left - 4 < l.x + l.w && bottom + 4 > l.y && top - 4 < l.y + l.h
  );
  const hitsCorner = corners.some(
    (c) =>
      c.x >= left - CORNER_PAD &&
      c.x <= right + CORNER_PAD &&
      c.y >= top - CORNER_PAD &&
      c.y <= bottom + CORNER_PAD
  );
  const nearBottom =
    typeof viewportWorldBottom === "number" &&
    Number.isFinite(viewportWorldBottom) &&
    bottom > viewportWorldBottom - VIEWPORT_BOTTOM_PAD;

  return {
    clear: !hitsCard && !hitsLabel && !hitsCorner && !nearBottom,
    penalty:
      (hitsCard ? 1000 : 0) +
      (hitsLabel ? 500 : 0) +
      (hitsCorner ? 250 : 0) +
      (nearBottom ? 100 : 0)
  };
}

function pointAtArcLength(pts: readonly Pt[], dist: number): Pt {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + len >= dist || i === pts.length - 2) {
      const t = len > 0.001 ? clamp((dist - acc) / len, 0, 1) : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    acc += len;
  }
  return pts[pts.length - 1];
}

/**
 * Single unified label placement rule used across static OVG, drag fast-preview, and elastic scroll:
 * prefers the exact arc-length midpoint when clear of cards/labels/interior 90° bend corners,
 * then tries straight-segment midpoints closest to the geometric midpoint, then arc-length shifts,
 * and finally gentle vertical nudges.
 */
function computePolylineLabelPosition(
  pts: readonly Pt[],
  label: string | undefined,
  placedLabels: ReadonlyArray<LabelBox>,
  boxes: readonly EdgeCardBox[],
  viewportWorldBottom?: number
): Pt {
  if (pts.length < 2) return pts[0] ? { x: pts[0].x, y: pts[0].y } : { x: 0, y: 0 };

  let totalLen = 0;
  const segMids: Array<{ pt: Pt; midS: number; len: number }> = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len >= 24) {
      segMids.push({
        pt: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        midS: totalLen + len / 2,
        len
      });
    }
    totalLen += len;
  }
  if (totalLen < 1) {
    return { x: pts[0].x, y: pts[0].y };
  }

  const w = estimateLabelWidth(label);
  const half = totalLen / 2;
  const midPt = pointAtArcLength(pts, half);
  const corners = pts.length > 2 ? pts.slice(1, -1) : [];
  const minS = Math.min(12, half);
  const maxS = Math.max(half, totalLen - 12);

  // 1. Always prefer exact arc-length midpoint if clear (including interior bend corners)
  let best: Pt = midPt;
  const midCheck = scoreLabelCandidate(midPt.x, midPt.y, w, placedLabels, boxes, viewportWorldBottom, corners);
  if (midCheck.clear) return midPt;
  let bestPenalty = midCheck.penalty;

  // 2. Prefer midpoints of straight segments closest to half arc-length (gently favoring longer spans)
  segMids.sort((a, b) => (Math.abs(a.midS - half) - a.len * 0.05) - (Math.abs(b.midS - half) - b.len * 0.05));
  for (const seg of segMids) {
    const check = scoreLabelCandidate(seg.pt.x, seg.pt.y, w, placedLabels, boxes, viewportWorldBottom, corners);
    if (check.clear) return seg.pt;
    const penalty = check.penalty + Math.abs(seg.midS - half) * 0.05;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = seg.pt;
    }
  }

  // 3. Symmetric gentle shifts along the polyline
  const seenDist = new Set<number>([Math.round(half)]);
  for (const delta of LABEL_ARC_OFFSETS) {
    const s = Math.round(clamp(half + delta, minS, maxS));
    if (seenDist.has(s)) continue;
    seenDist.add(s);
    const pt = pointAtArcLength(pts, s);
    const check = scoreLabelCandidate(pt.x, pt.y, w, placedLabels, boxes, viewportWorldBottom, corners);
    if (check.clear) return pt;
    const penalty = check.penalty + Math.abs(delta) * 0.05;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = pt;
    }
  }

  // 4. Fallback: gentle vertical nudges around the geometric midpoint if all polyline samples collide
  for (const dy of LABEL_Y_NUDGES) {
    const pt = { x: midPt.x, y: midPt.y + dy };
    const check = scoreLabelCandidate(pt.x, pt.y, w, placedLabels, boxes, viewportWorldBottom, corners);
    if (check.clear) return pt;
    const penalty = check.penalty + Math.abs(dy) * 0.1 + 5;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = pt;
    }
  }

  return best;
}

function buildHorizontalBezier(
  sx: number,
  sy: number,
  dx: number,
  dy: number,
  srcSide: PortSide,
  dstSide: PortSide
): { d: string; bezier: [Pt, Pt, Pt, Pt]; mid: Pt } {
  const dist = Math.max(55, Math.abs(dx - sx) * 0.45);
  const outDir = srcSide === "right" ? 1 : -1;
  const inDir = dstSide === "right" ? 1 : -1;
  const c1x = sx + outDir * dist;
  const c2x = dx + inDir * dist;
  const bezier: [Pt, Pt, Pt, Pt] = [
    { x: sx, y: sy },
    { x: c1x, y: sy },
    { x: c2x, y: dy },
    { x: dx, y: dy }
  ];
  return {
    d: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${dy}, ${dx} ${dy}`,
    bezier,
    mid: evalCubicBezier(bezier, 0.5)
  };
}

function evalCubicBezier(bezier: readonly [Pt, Pt, Pt, Pt], t: number): Pt {
  const [p0, p1, p2, p3] = bezier;
  const mt = 1 - t;
  return {
    x:
      mt * mt * mt * p0.x +
      3 * mt * mt * t * p1.x +
      3 * mt * t * t * p2.x +
      t * t * t * p3.x,
    y:
      mt * mt * mt * p0.y +
      3 * mt * mt * t * p1.y +
      3 * mt * t * t * p2.y +
      t * t * t * p3.y
  };
}

function computeBezierLabelPosition(
  bezier: readonly [Pt, Pt, Pt, Pt],
  label: string | undefined,
  placedLabels: ReadonlyArray<LabelBox>,
  boxes: readonly EdgeCardBox[],
  viewportWorldBottom?: number
): Pt {
  const w = estimateLabelWidth(label);
  const ts = [0.5, 0.4, 0.6, 0.3, 0.7];
  let best = evalCubicBezier(bezier, 0.5);
  let bestPenalty = Infinity;

  for (const t of ts) {
    const pt = evalCubicBezier(bezier, t);
    const check = scoreLabelCandidate(pt.x, pt.y, w, placedLabels, boxes, viewportWorldBottom);
    if (check.clear) return pt;
    const penalty = check.penalty + Math.abs(t - 0.5) * 10;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = pt;
    }
  }

  for (const dy of LABEL_Y_NUDGES) {
    const mid = evalCubicBezier(bezier, 0.5);
    const pt = { x: mid.x, y: mid.y + dy };
    const check = scoreLabelCandidate(pt.x, pt.y, w, placedLabels, boxes, viewportWorldBottom);
    if (check.clear) return pt;
    const penalty = check.penalty + Math.abs(dy) * 0.1 + 5;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = pt;
    }
  }

  return best;
}

function computeFastPreviewForEdge(
  edge: CanvasEdgeModel,
  src: EdgeCardBox,
  dst: EdgeCardBox,
  edgeStyle: EdgeStyleMode
): RoutedEdgeGeometry {
  const sy = computeRawSourceY(src, edge.anchorLine, edge.targetUri);
  const dy = computeRawTargetY(dst);

  const rightToLeft = dst.x >= src.x + src.width + 24;
  const leftToRight = src.x >= dst.x + dst.width + 24;
  const srcSide: PortSide = rightToLeft ? "right" : leftToRight ? "left" : "right";
  const dstSide: PortSide = rightToLeft ? "left" : leftToRight ? "right" : "right";
  const sx = srcSide === "right" ? src.x + src.width : src.x;
  const dx = dstSide === "right" ? dst.x + dst.width : dst.x;
  const midX =
    rightToLeft || leftToRight
      ? (sx + dx) / 2
      : Math.max(src.x + src.width, dst.x + dst.width) + STUB_LEN;

  if (edgeStyle === "bezier") {
    const { d, bezier, mid } = buildHorizontalBezier(sx, sy, dx, dy, srcSide, dstSide);
    return {
      d,
      midX: mid.x,
      midY: mid.y,
      bezier,
      srcSide,
      dstSide,
      autoCoord: midX,
      appliedCoord: midX,
      minCoord: -Infinity,
      maxCoord: Infinity
    };
  }

  const points: Pt[] = [
    { x: sx, y: sy },
    { x: midX, y: sy },
    { x: midX, y: dy },
    { x: dx, y: dy }
  ];
  return {
    d: buildRoundedOrthogonalPath(points, CORNER_RADIUS),
    midX,
    midY: (sy + dy) / 2,
    points,
    draggableSegment: { axis: "x", p1: points[1], p2: points[2] },
    srcSide,
    dstSide,
    autoCoord: midX,
    appliedCoord: midX,
    minCoord: -Infinity,
    maxCoord: Infinity
  };
}

function findDraggableSegment(pts: readonly Pt[]): { axis: DragAxis; dragIdx: number; autoCoord: number } {
  let bestIdx = 1;
  let bestLen = -1;
  for (let i = 1; i < pts.length - 2; i++) {
    const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = i;
    }
  }
  const p1 = pts[bestIdx];
  const p2 = pts[bestIdx + 1];
  if (!p1 || !p2) return { axis: "x", dragIdx: -1, autoCoord: 0 };
  const isVert = Math.abs(p1.x - p2.x) < 0.5;
  return {
    axis: isVert ? "x" : "y",
    dragIdx: bestIdx,
    autoCoord: isVert ? p1.x : p1.y
  };
}

function simplifyOrthogonalPolyline(pts: readonly Pt[]): Pt[] {
  if (pts.length <= 2) return [...pts];
  const out: Pt[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = out[out.length - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) < 0.5) continue;
    const sameX = Math.abs(prev.x - curr.x) < 0.5 && Math.abs(curr.x - next.x) < 0.5;
    const sameY = Math.abs(prev.y - curr.y) < 0.5 && Math.abs(curr.y - next.y) < 0.5;
    if (!sameX && !sameY) {
      out.push(curr);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function findNearestIndex(arr: readonly number[], val: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs(arr[i] - val);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function segmentIntersectsRect(p1: Pt, p2: Pt, r: Rect): boolean {
  return (
    Math.max(p1.x, p2.x) > r.left &&
    Math.min(p1.x, p2.x) < r.right &&
    Math.max(p1.y, p2.y) > r.top &&
    Math.min(p1.y, p2.y) < r.bottom
  );
}

function segmentsCrossOrthogonally(a1: Pt, a2: Pt, b1: Pt, b2: Pt): boolean {
  const aHoriz = Math.abs(a1.y - a2.y) < 0.5;
  const bHoriz = Math.abs(b1.y - b2.y) < 0.5;
  if (aHoriz === bHoriz) return false;
  const h1 = aHoriz ? a1 : b1;
  const h2 = aHoriz ? a2 : b2;
  const v1 = aHoriz ? b1 : a1;
  const v2 = aHoriz ? b2 : a2;
  return (
    v1.x > Math.min(h1.x, h2.x) &&
    v1.x < Math.max(h1.x, h2.x) &&
    h1.y > Math.min(v1.y, v2.y) &&
    h1.y < Math.max(v1.y, v2.y)
  );
}

function segmentsOverlapCollinear(a1: Pt, a2: Pt, b1: Pt, b2: Pt): boolean {
  const aVert = Math.abs(a1.x - a2.x) < 0.5;
  const bVert = Math.abs(b1.x - b2.x) < 0.5;
  if (aVert !== bVert) return false;
  if (aVert) {
    return (
      Math.abs(a1.x - b1.x) < 1 &&
      Math.max(a1.y, a2.y) > Math.min(b1.y, b2.y) &&
      Math.min(a1.y, a2.y) < Math.max(b1.y, b2.y)
    );
  }
  return (
    Math.abs(a1.y - b1.y) < 1 &&
    Math.max(a1.x, a2.x) > Math.min(b1.x, b2.x) &&
    Math.min(a1.x, a2.x) < Math.max(b1.x, b2.x)
  );
}
