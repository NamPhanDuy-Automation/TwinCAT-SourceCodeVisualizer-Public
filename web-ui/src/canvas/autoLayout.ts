import type { CanvasEdgeModel } from "../types.ts";
import { clamp } from "./edgeRouter.ts";

export interface AutoLayoutCardInput {
  uri: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isOverview?: boolean;
  kind?: string;
  getLineAnchorY(line: number): number | null;
  getMemberAnchorY?(targetUri: string): number | null;
}

interface LayoutNode {
  key: string;
  width: number;
  height: number;
  isProj: boolean;
  isLeafKind: boolean;
}

interface EdgeSpec {
  src: number;
  dst: number;
  srcBias: number;
  dstBias: number;
}

interface AdjRef {
  neighbor: number;
  bias: number;
}

const ORIGIN_X = 60;
const ORIGIN_Y = 60;
const GAP_X = 96;
const GAP_Y = 40;
const COMPONENT_GAP_Y = 72;
const MIN_WIDTH = 120;
const MIN_HEIGHT = 80;
const CROSSING_PASSES = 6;
const ALIGN_PASSES = 2;
const LEAF_KINDS = new Set(["gvl", "struct", "enum", "union", "type"]);

export function computeAutoLayout(
  cards: readonly AutoLayoutCardInput[],
  edges: readonly CanvasEdgeModel[]
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  if (cards.length === 0) return positions;

  const cardByKey = new Map<string, AutoLayoutCardInput>();
  const nodes: LayoutNode[] = [];
  for (const c of cards) {
    const key = c.uri.toLowerCase();
    if (cardByKey.has(key)) continue;
    cardByKey.set(key, c);
    nodes.push({
      key,
      width: Math.max(MIN_WIDTH, c.width),
      height: Math.max(MIN_HEIGHT, c.height),
      isProj: c.isOverview === true || c.kind?.toLowerCase() === "file",
      isLeafKind: c.kind !== undefined && LEAF_KINDS.has(c.kind.toLowerCase())
    });
  }
  nodes.sort((a, b) => a.key.localeCompare(b.key));
  if (nodes.length === 1) {
    positions.set(nodes[0].key, { x: ORIGIN_X, y: ORIGIN_Y });
    return positions;
  }

  const indexByKey = new Map<string, number>();
  nodes.forEach((n, i) => indexByKey.set(n.key, i));

  // Collapse parallel (src, dst) edges while averaging relative source port offsets
  const accum = new Map<string, { src: number; dst: number; sumSrc: number; sumDst: number; count: number }>();
  for (const e of edges) {
    const sKey = e.sourceUri.toLowerCase();
    const dKey = e.targetUri.toLowerCase();
    const src = indexByKey.get(sKey);
    const dst = indexByKey.get(dKey);
    if (src === undefined || dst === undefined || src === dst) continue;

    const srcCard = cardByKey.get(sKey)!;
    const srcH = nodes[src].height;
    const dstH = nodes[dst].height;
    const lineY =
      typeof e.anchorLine === "number"
        ? srcCard.getLineAnchorY(e.anchorLine)
        : (srcCard.getMemberAnchorY?.(e.targetUri) ?? null);
    const relSrcY = clamp(lineY !== null ? lineY - srcCard.y : srcH / 2, 18, Math.max(18, srcH - 10));
    const relDstY = clamp(Math.min(42, dstH / 2), 18, Math.max(18, dstH - 10));

    const pk = `${src}->${dst}`;
    const prev = accum.get(pk);
    if (prev) {
      prev.sumSrc += relSrcY / srcH;
      prev.sumDst += relDstY / dstH;
      prev.count++;
    } else {
      accum.set(pk, { src, dst, sumSrc: relSrcY / srcH, sumDst: relDstY / dstH, count: 1 });
    }
  }

  const allEdges: EdgeSpec[] = Array.from(accum.values(), (a) => ({
    src: a.src,
    dst: a.dst,
    srcBias: (a.sumSrc / a.count - 0.5) * 0.45,
    dstBias: (a.sumDst / a.count - 0.5) * 0.25
  }));

  const components = splitConnectedComponents(nodes, allEdges);
  let cursorY = ORIGIN_Y;
  for (const compIds of components) {
    cursorY += layoutComponent(compIds, nodes, allEdges, cursorY, positions) + COMPONENT_GAP_Y;
  }
  return positions;
}

function splitConnectedComponents(nodes: readonly LayoutNode[], edges: readonly EdgeSpec[]): number[][] {
  const n = nodes.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const e of edges) {
    adj[e.src].push(e.dst);
    adj[e.dst].push(e.src);
  }

  const visited = new Uint8Array(n);
  const comps: { ids: number[]; hasProj: boolean; minKey: string }[] = [];
  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    const ids: number[] = [];
    const stack = [start];
    visited[start] = 1;
    let hasProj = false;
    while (stack.length > 0) {
      const u = stack.pop()!;
      ids.push(u);
      if (nodes[u].isProj) hasProj = true;
      for (const v of adj[u]) {
        if (!visited[v]) {
          visited[v] = 1;
          stack.push(v);
        }
      }
    }
    ids.sort((a, b) => (nodes[a].isProj !== nodes[b].isProj ? (nodes[a].isProj ? -1 : 1) : a - b));
    comps.push({ ids, hasProj, minKey: nodes[ids[0]].key });
  }

  // Prioritize PROJ component first, then larger clusters, then deterministic URI order
  comps.sort((a, b) =>
    a.hasProj !== b.hasProj
      ? (a.hasProj ? -1 : 1)
      : b.ids.length !== a.ids.length
        ? b.ids.length - a.ids.length
        : a.minKey.localeCompare(b.minKey)
  );
  return comps.map((c) => c.ids);
}

function layoutComponent(
  globalIds: readonly number[],
  nodes: readonly LayoutNode[],
  allEdges: readonly EdgeSpec[],
  originY: number,
  out: Map<string, { x: number; y: number }>
): number {
  const m = globalIds.length;
  if (m === 1) {
    const node = nodes[globalIds[0]];
    out.set(node.key, { x: ORIGIN_X, y: Math.round(originY) });
    return node.height;
  }

  const localOf = new Map<number, number>();
  globalIds.forEach((gid, i) => localOf.set(gid, i));
  const localEdges: EdgeSpec[] = [];
  for (const e of allEdges) {
    const src = localOf.get(e.src);
    const dst = localOf.get(e.dst);
    if (src !== undefined && dst !== undefined) {
      localEdges.push({ src, dst, srcBias: e.srcBias, dstBias: e.dstBias });
    }
  }

  const dagEdges = breakCyclesDfs(m, globalIds, nodes, localEdges);
  const { layers, numLayers } = assignLayers(m, globalIds, nodes, dagEdges);
  const realLayers = reduceCrossings(m, numLayers, layers, dagEdges);
  return assignCoordinates(realLayers, m, globalIds, nodes, dagEdges, originY, out);
}

function breakCyclesDfs(
  m: number,
  globalIds: readonly number[],
  nodes: readonly LayoutNode[],
  edges: readonly EdgeSpec[]
): EdgeSpec[] {
  const outIdx: number[][] = Array.from({ length: m }, () => []);
  const inDeg = new Int32Array(m);
  const outDeg = new Int32Array(m);
  edges.forEach((e, i) => {
    outIdx[e.src].push(i);
    outDeg[e.src]++;
    inDeg[e.dst]++;
  });

  // Deterministic root ordering: PROJ first, GVL/DUT leaves last, sources first, then out-in delta
  const rootOrder = Array.from({ length: m }, (_, i) => i).sort((a, b) => {
    const nA = nodes[globalIds[a]];
    const nB = nodes[globalIds[b]];
    if (nA.isProj !== nB.isProj) return nA.isProj ? -1 : 1;
    if (nA.isLeafKind !== nB.isLeafKind) return nA.isLeafKind ? 1 : -1;
    if ((inDeg[a] === 0) !== (inDeg[b] === 0)) return inDeg[a] === 0 ? -1 : 1;
    return outDeg[b] - inDeg[b] - (outDeg[a] - inDeg[a]) || a - b;
  });

  const color = new Uint8Array(m); // 0=unvisited, 1=active, 2=done
  const reversed = new Uint8Array(edges.length);
  for (const root of rootOrder) {
    if (color[root] !== 0) continue;
    color[root] = 1;
    const frames = [{ u: root, cursor: 0 }];
    while (frames.length > 0) {
      const top = frames[frames.length - 1];
      if (top.cursor >= outIdx[top.u].length) {
        color[top.u] = 2;
        frames.pop();
        continue;
      }
      const ei = outIdx[top.u][top.cursor++];
      const v = edges[ei].dst;
      if (color[v] === 1) reversed[ei] = 1;
      else if (color[v] === 0) {
        color[v] = 1;
        frames.push({ u: v, cursor: 0 });
      }
    }
  }

  const seenDag = new Set<string>();
  const dagEdges: EdgeSpec[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const src = reversed[i] ? e.dst : e.src;
    const dst = reversed[i] ? e.src : e.dst;
    const k = `${src}->${dst}`;
    if (src === dst || seenDag.has(k)) continue;
    seenDag.add(k);
    dagEdges.push({
      src,
      dst,
      srcBias: reversed[i] ? e.dstBias : e.srcBias,
      dstBias: reversed[i] ? e.srcBias : e.dstBias
    });
  }
  return dagEdges;
}

function assignLayers(
  m: number,
  globalIds: readonly number[],
  nodes: readonly LayoutNode[],
  dagEdges: readonly EdgeSpec[]
): { layers: Int32Array; numLayers: number } {
  const preds: number[][] = Array.from({ length: m }, () => []);
  const succs: number[][] = Array.from({ length: m }, () => []);
  const inDeg = new Int32Array(m);
  for (const e of dagEdges) {
    preds[e.dst].push(e.src);
    succs[e.src].push(e.dst);
    inDeg[e.dst]++;
  }

  const queue: number[] = [];
  for (let u = 0; u < m; u++) if (inDeg[u] === 0) queue.push(u);
  const topo: number[] = [];
  for (let h = 0; h < queue.length; h++) {
    const u = queue[h];
    topo.push(u);
    for (const v of succs[u]) if (--inDeg[v] === 0) queue.push(v);
  }

  // Longest path from sources (left -> right)
  const layer = new Int32Array(m);
  for (const u of topo) {
    for (const v of succs[u]) layer[v] = Math.max(layer[v], layer[u] + 1);
  }

  // Pull non-PROJ roots rightward right next to their nearest successor
  for (let i = topo.length - 1; i >= 0; i--) {
    const u = topo[i];
    if (nodes[globalIds[u]].isProj || preds[u].length > 0 || succs[u].length === 0) continue;
    let minSucc = Infinity;
    for (const v of succs[u]) minSucc = Math.min(minSucc, layer[v]);
    if (minSucc !== Infinity && minSucc - 1 > layer[u]) layer[u] = minSucc - 1;
  }

  // Keep leaf nodes (including GVL/DUT sinks) tightly adjacent to their callers
  for (let u = 0; u < m; u++) {
    if (succs[u].length > 0 || preds[u].length === 0) continue;
    let maxPred = 0;
    for (const p of preds[u]) maxPred = Math.max(maxPred, layer[p]);
    layer[u] = maxPred + 1;
  }

  const used = Array.from(new Set(layer)).sort((a, b) => a - b);
  const remap = new Map<number, number>(used.map((v, i) => [v, i]));
  for (let u = 0; u < m; u++) layer[u] = remap.get(layer[u]) ?? 0;
  return { layers: layer, numLayers: used.length };
}

function reduceCrossings(
  m: number,
  numLayers: number,
  nodeLayer: Int32Array,
  dagEdges: readonly EdgeSpec[]
): number[][] {
  const layerOrder: number[][] = Array.from({ length: numLayers }, () => []);
  for (let u = 0; u < m; u++) layerOrder[nodeLayer[u]].push(u);

  let totalVerts = m;
  const preds: AdjRef[][] = Array.from({ length: m }, () => []);
  const succs: AdjRef[][] = Array.from({ length: m }, () => []);
  for (const e of dagEdges) {
    const lSrc = nodeLayer[e.src];
    const lDst = nodeLayer[e.dst];
    if (lDst <= lSrc) continue;
    let prev = e.src;
    let prevBias = e.srcBias;
    for (let l = lSrc + 1; l < lDst; l++) {
      const dummy = totalVerts++;
      preds.push([{ neighbor: prev, bias: prevBias }]);
      succs.push([]);
      succs[prev].push({ neighbor: dummy, bias: 0 });
      layerOrder[l].push(dummy);
      prev = dummy;
      prevBias = 0;
    }
    succs[prev].push({ neighbor: e.dst, bias: e.dstBias });
    preds[e.dst].push({ neighbor: prev, bias: prevBias });
  }

  const pos = new Int32Array(totalVerts);
  const refreshPos = (l: number): void => layerOrder[l].forEach((v, i) => (pos[v] = i));
  for (let l = 0; l < numLayers; l++) refreshPos(l);

  const sweep = (l: number, adj: readonly AdjRef[][], useMedian: boolean): void => {
    const list = layerOrder[l];
    if (list.length <= 1) return;
    const scored = list.map((v, curIdx) => {
      const refs = adj[v];
      if (refs.length === 0) return { v, curIdx, score: curIdx };
      const vals = refs.map((r) => pos[r.neighbor] + r.bias);
      let score: number;
      if (useMedian) {
        vals.sort((a, b) => a - b);
        const mid = vals.length >> 1;
        score = vals.length % 2 === 1 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
      } else {
        score = vals.reduce((s, val) => s + val, 0) / vals.length;
      }
      return { v, curIdx, score };
    });
    scored.sort((a, b) => a.score - b.score || a.curIdx - b.curIdx || a.v - b.v);
    for (let i = 0; i < scored.length; i++) list[i] = scored[i].v;
    refreshPos(l);
  };

  for (let pass = 0; pass < CROSSING_PASSES; pass++) {
    const useMedian = pass % 2 === 1;
    for (let l = 1; l < numLayers; l++) sweep(l, preds, useMedian);
    for (let l = numLayers - 2; l >= 0; l--) sweep(l, succs, useMedian);
  }
  return layerOrder.map((list) => list.filter((v) => v < m));
}

function assignCoordinates(
  realLayers: readonly number[][],
  m: number,
  globalIds: readonly number[],
  nodes: readonly LayoutNode[],
  dagEdges: readonly EdgeSpec[],
  originY: number,
  out: Map<string, { x: number; y: number }>
): number {
  const numLayers = realLayers.length;
  const layerX = new Float64Array(numLayers);
  let curX = ORIGIN_X;
  for (let l = 0; l < numLayers; l++) {
    layerX[l] = curX;
    let maxW = 0;
    for (const u of realLayers[l]) maxW = Math.max(maxW, nodes[globalIds[u]].width);
    curX += maxW + GAP_X;
  }

  const yPos = new Float64Array(m);
  const heights = realLayers.map((list) =>
    list.reduce((sum, u, i) => sum + nodes[globalIds[u]].height + (i > 0 ? GAP_Y : 0), 0)
  );
  const maxLayerH = Math.max(0, ...heights);
  for (let l = 0; l < numLayers; l++) {
    let curY = (maxLayerH - heights[l]) / 2;
    for (const u of realLayers[l]) {
      yPos[u] = curY;
      curY += nodes[globalIds[u]].height + GAP_Y;
    }
  }

  const preds: number[][] = Array.from({ length: m }, () => []);
  const succs: number[][] = Array.from({ length: m }, () => []);
  for (const e of dagEdges) {
    preds[e.dst].push(e.src);
    succs[e.src].push(e.dst);
  }

  const alignLayer = (l: number, adj: readonly number[][]): void => {
    const list = realLayers[l];
    if (list.length === 0) return;
    const desired = list.map((u) => {
      const nb = adj[u];
      if (nb.length === 0) return yPos[u];
      const avgCenter = nb.reduce((s, v) => s + yPos[v] + nodes[globalIds[v]].height / 2, 0) / nb.length;
      return 0.65 * (avgCenter - nodes[globalIds[u]].height / 2) + 0.35 * yPos[u];
    });
    yPos[list[0]] = desired[0];
    for (let i = 1; i < list.length; i++) {
      yPos[list[i]] = Math.max(desired[i], yPos[list[i - 1]] + nodes[globalIds[list[i - 1]]].height + GAP_Y);
    }
    for (let i = list.length - 2; i >= 0; i--) {
      const maxTop = yPos[list[i + 1]] - GAP_Y - nodes[globalIds[list[i]]].height;
      if (yPos[list[i]] < desired[i]) yPos[list[i]] = Math.min(desired[i], maxTop);
    }
  };

  for (let p = 0; p < ALIGN_PASSES; p++) {
    for (let l = 1; l < numLayers; l++) alignLayer(l, preds);
    for (let l = numLayers - 2; l >= 0; l--) alignLayer(l, succs);
  }

  let minY = Infinity;
  let maxBottom = -Infinity;
  for (const list of realLayers) {
    for (const u of list) {
      minY = Math.min(minY, yPos[u]);
      maxBottom = Math.max(maxBottom, yPos[u] + nodes[globalIds[u]].height);
    }
  }
  const shiftY = originY - (Number.isFinite(minY) ? minY : 0);
  for (let l = 0; l < numLayers; l++) {
    const x = Math.round(layerX[l]);
    for (const u of realLayers[l]) out.set(nodes[globalIds[u]].key, { x, y: Math.round(yPos[u] + shiftY) });
  }
  return Number.isFinite(maxBottom) && Number.isFinite(minY) ? maxBottom - minY : 0;
}
