import assert from "node:assert/strict";
import test from "node:test";
import type { EdgeCardBox } from "../src/canvas/edgeRouter.ts";
import { computeOvgEdgeGeometries } from "../src/canvas/ovgRouter.ts";
import type { CanvasEdgeModel } from "../src/types.ts";

const LABEL_H = 18;
const CORNER_PAD = 4;

function makeBox(
  uri: string,
  x: number,
  y: number,
  width: number,
  height: number,
  anchorMap: Record<number, number> = {}
): EdgeCardBox {
  return {
    uri,
    x,
    y,
    width,
    height,
    bodyTop: y + 30,
    bodyBottom: y + height - 6,
    getLineAnchorY: (line) => anchorMap[line] ?? null
  };
}

function estimateLabelWidth(label: string | undefined): number {
  return Math.max(36, (label ?? "").length * 6.5 + 14);
}

function overlapsCorner(cx: number, cy: number, w: number, corner: { x: number; y: number }): boolean {
  const left = cx - w / 2;
  const right = cx + w / 2;
  const top = cy - LABEL_H / 2;
  const bottom = cy + LABEL_H / 2;
  return (
    corner.x >= left - CORNER_PAD &&
    corner.x <= right + CORNER_PAD &&
    corner.y >= top - CORNER_PAD &&
    corner.y <= bottom + CORNER_PAD
  );
}

function overlapsBox(cx: number, cy: number, w: number, box: EdgeCardBox): boolean {
  const left = cx - w / 2;
  const right = cx + w / 2;
  const top = cy - LABEL_H / 2;
  const bottom = cy + LABEL_H / 2;
  return right > box.x && left < box.x + box.width && bottom > box.y && top < box.y + box.height;
}

function liesOnPolylineSegment(
  cx: number,
  cy: number,
  pts: ReadonlyArray<{ x: number; y: number }>,
  eps = 0.5
): boolean {
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const minX = Math.min(a.x, b.x) - eps;
    const maxX = Math.max(a.x, b.x) + eps;
    const minY = Math.min(a.y, b.y) - eps;
    const maxY = Math.max(a.y, b.y) + eps;
    if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) {
      return true;
    }
  }
  return false;
}

test("avoids 90-degree interior bend corners on asymmetric obstacle layout", () => {
  const src = makeBox("file:///FB_SignalHandlingIntern.TcPOU", 20, 40, 385, 300, { 11: 265 });
  const obstacle = makeBox("file:///I_SignalHandling.TcIO", 488, 40, 380, 140);
  const dst = makeBox("file:///FB_SignalHandlingIntern.TcPOU#SetOutput", 583, 195, 380, 130);
  const boxes = new Map<string, EdgeCardBox>([
    [src.uri.toLowerCase(), src],
    [obstacle.uri.toLowerCase(), obstacle],
    [dst.uri.toLowerCase(), dst]
  ]);
  const edge: CanvasEdgeModel = {
    id: "e1",
    sourceUri: src.uri,
    targetUri: dst.uri,
    label: "SetOutput",
    edgeKind: "call",
    anchorLine: 11
  };

  const geoms = computeOvgEdgeGeometries([edge], boxes, "smoothstep", {
    focusedUris: new Set([dst.uri.toLowerCase()])
  });
  const geom = geoms.get(edge.id);
  assert.ok(geom && geom.points && geom.points.length >= 4);

  const w = estimateLabelWidth(edge.label);
  const corners = geom.points.slice(1, -1);
  for (const corner of corners) {
    assert.equal(
      overlapsCorner(geom.midX, geom.midY, w, corner),
      false,
      `label (${geom.midX}, ${geom.midY}) overlapped bend corner (${corner.x}, ${corner.y})`
    );
  }
  for (const box of boxes.values()) {
    assert.equal(
      overlapsBox(geom.midX, geom.midY, w, box),
      false,
      `label (${geom.midX}, ${geom.midY}) overlapped card ${box.uri}`
    );
  }
  assert.equal(
    liesOnPolylineSegment(geom.midX, geom.midY, geom.points),
    true,
    `label (${geom.midX}, ${geom.midY}) should sit on a straight segment of ${JSON.stringify(geom.points)}`
  );
});

test("places label at exact midpoint on straight 2-point horizontal wire", () => {
  const src = makeBox("file:///A.TcPOU", 40, 100, 300, 200, { 1: 142 });
  const dst = makeBox("file:///B.TcPOU", 500, 100, 300, 200);
  const boxes = new Map<string, EdgeCardBox>([
    [src.uri.toLowerCase(), src],
    [dst.uri.toLowerCase(), dst]
  ]);
  const edge: CanvasEdgeModel = {
    id: "e_straight",
    sourceUri: src.uri,
    targetUri: dst.uri,
    label: "CallB",
    edgeKind: "call",
    anchorLine: 1
  };

  const geoms = computeOvgEdgeGeometries([edge], boxes, "smoothstep");
  const geom = geoms.get(edge.id);
  assert.ok(geom && geom.points && geom.points.length === 2);
  assert.equal(geom.midX, (340 + 500) / 2);
  assert.equal(geom.midY, 142);
});

test("keeps label position invariant across empty, source, and target focus states", () => {
  const src = makeBox("file:///FB_A.TcPOU", 20, 40, 385, 300, { 11: 265 });
  const obstacle = makeBox("file:///I_A.TcIO", 488, 40, 380, 140);
  const dst = makeBox("file:///FB_A.TcPOU#SetOutput", 583, 195, 380, 130);
  const boxes = new Map<string, EdgeCardBox>([
    [src.uri.toLowerCase(), src],
    [obstacle.uri.toLowerCase(), obstacle],
    [dst.uri.toLowerCase(), dst]
  ]);
  const edge: CanvasEdgeModel = {
    id: "e_focus",
    sourceUri: src.uri,
    targetUri: dst.uri,
    label: "SetOutput",
    edgeKind: "call",
    anchorLine: 11
  };

  const gNone = computeOvgEdgeGeometries([edge], boxes, "smoothstep", {
    focusedUris: new Set()
  }).get(edge.id)!;
  const gSrc = computeOvgEdgeGeometries([edge], boxes, "smoothstep", {
    focusedUris: new Set([src.uri.toLowerCase()])
  }).get(edge.id)!;
  const gDst = computeOvgEdgeGeometries([edge], boxes, "smoothstep", {
    focusedUris: new Set([dst.uri.toLowerCase()])
  }).get(edge.id)!;

  assert.equal(gSrc.midX, gNone.midX);
  assert.equal(gSrc.midY, gNone.midY);
  assert.equal(gDst.midX, gNone.midX);
  assert.equal(gDst.midY, gNone.midY);
});
