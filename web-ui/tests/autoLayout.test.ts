import test from "node:test";
import assert from "node:assert/strict";
import { computeAutoLayout, type AutoLayoutCardInput } from "../src/canvas/autoLayout.ts";
import type { CanvasEdgeModel } from "../src/types.ts";

function makeCard(
  uri: string,
  opts?: { x?: number; y?: number; width?: number; height?: number; isOverview?: boolean; kind?: string }
): AutoLayoutCardInput {
  const x = opts?.x ?? 0;
  const y = opts?.y ?? 0;
  const width = opts?.width ?? 470;
  const height = opts?.height ?? 340;
  return {
    uri,
    x,
    y,
    width,
    height,
    isOverview: opts?.isOverview,
    kind: opts?.kind,
    getLineAnchorY: (line) => y + 60 + line * 18,
    getMemberAnchorY: () => null
  };
}

function makeEdge(id: string, sourceUri: string, targetUri: string, anchorLine = 4): CanvasEdgeModel {
  return { id, sourceUri, targetUri, label: id, edgeKind: "call", anchorLine };
}

function assertNoOverlaps(
  cards: readonly AutoLayoutCardInput[],
  positions: ReadonlyMap<string, { x: number; y: number }>,
  label: string
): void {
  assert.equal(positions.size, cards.length, `${label}: position count must match unique cards`);
  const rects = cards.map((c) => {
    const pos = positions.get(c.uri.toLowerCase());
    assert.ok(pos, `${label}: missing position for ${c.uri}`);
    assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y), `${label}: non-finite coords for ${c.uri}`);
    return {
      uri: c.uri,
      left: pos.x,
      right: pos.x + c.width,
      top: pos.y,
      bottom: pos.y + c.height
    };
  });

  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlapX = a.left < b.right && a.right > b.left;
      const overlapY = a.top < b.bottom && a.bottom > b.top;
      assert.equal(
        overlapX && overlapY,
        false,
        `${label}: overlap detected between ${a.uri} and ${b.uri}`
      );
    }
  }
}

test("handles 0 and 1 node", () => {
  const empty = computeAutoLayout([], []);
  assert.equal(empty.size, 0);

  const single = [makeCard("file:///P/MAIN.TcPOU")];
  const singlePos = computeAutoLayout(single, []);
  assertNoOverlaps(single, singlePos, "single");
  assert.deepEqual(singlePos.get("file:///p/main.tcpou"), { x: 60, y: 60 });
});

test("lays out chain DAG strictly left-to-right with 96px gap", () => {
  const cards = [
    makeCard("file:///P/A.TcPOU", { width: 470, height: 300 }),
    makeCard("file:///P/B.TcPOU", { width: 420, height: 340 }),
    makeCard("file:///P/C.TcPOU", { width: 380, height: 260 })
  ];
  const edges = [
    makeEdge("e1", cards[0].uri, cards[1].uri),
    makeEdge("e2", cards[1].uri, cards[2].uri)
  ];
  const pos = computeAutoLayout(cards, edges);
  assertNoOverlaps(cards, pos, "chain");

  const a = pos.get(cards[0].uri.toLowerCase())!;
  const b = pos.get(cards[1].uri.toLowerCase())!;
  const c = pos.get(cards[2].uri.toLowerCase())!;
  assert.equal(b.x, a.x + 470 + 96);
  assert.equal(c.x, b.x + 420 + 96);
});

test("lays out diamond graph and pulls leaf GVL right next to caller", () => {
  const main = makeCard("file:///P/MAIN.TcPOU", { width: 470, height: 300, kind: "Program" });
  const fbA = makeCard("file:///P/FB_A.TcPOU", { width: 470, height: 280, kind: "Function Block" });
  const fbB = makeCard("file:///P/FB_B.TcPOU", { width: 470, height: 280, kind: "Function Block" });
  const fbEnd = makeCard("file:///P/FB_End.TcPOU", { width: 470, height: 280, kind: "Function Block" });
  const gvl = makeCard("file:///P/GVL_IO.TcGVL", { width: 400, height: 240, kind: "GVL" });
  const dut = makeCard("file:///P/ST_Cfg.TcDUT", { width: 400, height: 220, kind: "Struct" });
  const cards = [main, fbA, fbB, fbEnd, gvl, dut];
  const edges = [
    makeEdge("e1", main.uri, fbA.uri, 3),
    makeEdge("e2", main.uri, fbB.uri, 9),
    makeEdge("e3", fbA.uri, fbEnd.uri, 4),
    makeEdge("e4", fbB.uri, fbEnd.uri, 4),
    makeEdge("e5", main.uri, gvl.uri, 12),
    makeEdge("e6", fbEnd.uri, dut.uri, 5)
  ];
  const pos = computeAutoLayout(cards, edges);
  assertNoOverlaps(cards, pos, "diamond+leaves");

  const pMain = pos.get(main.uri.toLowerCase())!;
  const pA = pos.get(fbA.uri.toLowerCase())!;
  const pB = pos.get(fbB.uri.toLowerCase())!;
  const pEnd = pos.get(fbEnd.uri.toLowerCase())!;
  const pGvl = pos.get(gvl.uri.toLowerCase())!;
  const pDut = pos.get(dut.uri.toLowerCase())!;

  assert.equal(pA.x, pB.x);
  assert.equal(Math.abs(pB.y - (pA.y + fbA.height)) , 40);
  // GVL only called by MAIN (layer 0) stays in layer 1, NOT pushed to layer 3
  assert.equal(pGvl.x, pA.x);
  assert.ok(pEnd.x > pA.x);
  assert.equal(pDut.x, pEnd.x + fbEnd.width + 96);
  // Port-aware order keeps fbA above fbB (main calls fbA at line 3, fbB at line 9)
  assert.ok(pA.y < pB.y);
  assert.ok(pMain.x < pA.x);
});

test("handles 2-way cycle without hanging or overlapping", () => {
  const a = makeCard("file:///P/FB_A.TcPOU");
  const b = makeCard("file:///P/FB_B.TcPOU");
  const c = makeCard("file:///P/FB_C.TcPOU");
  const cards = [a, b, c];
  const edges = [
    makeEdge("ab", a.uri, b.uri),
    makeEdge("ba", b.uri, a.uri),
    makeEdge("bc", b.uri, c.uri)
  ];
  const pos = computeAutoLayout(cards, edges);
  assertNoOverlaps(cards, pos, "cycle");
  const pA = pos.get(a.uri.toLowerCase())!;
  const pB = pos.get(b.uri.toLowerCase())!;
  const pC = pos.get(c.uri.toLowerCase())!;
  // Cycle hub B (out=2, in=1) breaks the cycle cleanly left of both A and C
  assert.notEqual(pA.x, pB.x);
  assert.ok(pB.x < pC.x);
});

test("minimizes crossings across multi-layer skip edges using dummy nodes", () => {
  const root = makeCard("file:///P/00_Root.TcPOU", { height: 220 });
  const l1Top = makeCard("file:///P/L1_A.TcPOU", { height: 220 });
  const l1Bot = makeCard("file:///P/L1_Z.TcPOU", { height: 220 });
  // Intentionally scrambled URIs in layer 2 and layer 3
  const l2Top = makeCard("file:///P/L2_Z.TcPOU", { height: 220 });
  const l2Bot = makeCard("file:///P/L2_A.TcPOU", { height: 220 });
  const l3Top = makeCard("file:///P/L3_Z.TcPOU", { height: 220 });
  const l3Bot = makeCard("file:///P/L3_A.TcPOU", { height: 220 });
  const cards = [root, l1Top, l1Bot, l2Top, l2Bot, l3Top, l3Bot];
  const edges = [
    makeEdge("r1", root.uri, l1Top.uri, 2),
    makeEdge("r2", root.uri, l1Bot.uri, 9),
    makeEdge("e1", l1Top.uri, l2Top.uri, 2),
    makeEdge("e2", l2Top.uri, l3Top.uri, 2),
    makeEdge("e3", l1Top.uri, l3Top.uri, 5), // Skip edge spanning 2 layers (dummy node at layer 2)
    makeEdge("e4", l1Bot.uri, l2Bot.uri, 2),
    makeEdge("e5", l2Bot.uri, l3Bot.uri, 2),
    makeEdge("e6", l1Bot.uri, l3Bot.uri, 5) // Skip edge spanning 2 layers (dummy node at layer 2)
  ];
  const pos = computeAutoLayout(cards, edges);
  assertNoOverlaps(cards, pos, "skip-edge");
  assert.equal(pos.get(l1Top.uri.toLowerCase())!.x, pos.get(l1Bot.uri.toLowerCase())!.x);
  assert.equal(pos.get(l2Top.uri.toLowerCase())!.x, pos.get(l2Bot.uri.toLowerCase())!.x);
  assert.ok(pos.get(l2Top.uri.toLowerCase())!.x > pos.get(l1Top.uri.toLowerCase())!.x);
  assert.equal(pos.get(l3Top.uri.toLowerCase())!.x, pos.get(l3Bot.uri.toLowerCase())!.x);
  assert.ok(pos.get(l3Top.uri.toLowerCase())!.x > pos.get(l2Top.uri.toLowerCase())!.x);
  // Same vertical order preserved across layers 1, 2, and 3 (0 crossings)
  const top1 = pos.get(l1Top.uri.toLowerCase())!.y < pos.get(l1Bot.uri.toLowerCase())!.y;
  const top2 = pos.get(l2Top.uri.toLowerCase())!.y < pos.get(l2Bot.uri.toLowerCase())!.y;
  const top3 = pos.get(l3Top.uri.toLowerCase())!.y < pos.get(l3Bot.uri.toLowerCase())!.y;
  assert.equal(top1, true);
  assert.equal(top2, true);
  assert.equal(top3, true);
});

test("separates disconnected components vertically by 72px with PROJ first and deterministic order", () => {
  const isolated = makeCard("file:///P/Z_Solo.TcPOU", { height: 260 });
  const c1a = makeCard("file:///P/C1_A.TcPOU", { height: 240 });
  const c1b = makeCard("file:///P/C1_B.TcPOU", { height: 240 });
  const proj = makeCard("file:///P/Plc.plcproj", { width: 360, height: 420, isOverview: true, kind: "File" });
  const cards = [isolated, c1a, c1b, proj];
  const edges = [makeEdge("e1", c1a.uri, c1b.uri)];

  const pos1 = computeAutoLayout(cards, edges);
  const pos2 = computeAutoLayout([...cards].reverse(), edges);
  assertNoOverlaps(cards, pos1, "disconnected");

  // Deterministic across input order permutations
  assert.deepEqual(pos1, pos2);

  const pProj = pos1.get(proj.uri.toLowerCase())!;
  const pC1a = pos1.get(c1a.uri.toLowerCase())!;
  const pSolo = pos1.get(isolated.uri.toLowerCase())!;

  // PROJ cluster on top, then 2-node cluster, then isolated node
  assert.equal(pProj.y, 60);
  assert.equal(pC1a.y, pProj.y + proj.height + 72);
  assert.equal(pSolo.y, pC1a.y + c1a.height + 72);
});

test("layouts 50-node TwinCAT-like graph with 0 overlaps in < 5ms", () => {
  const cards50 = Array.from({ length: 50 }, (_, i) =>
    makeCard(`file:///P/N${i}.TcPOU`, {
      x: (i % 7) * 520,
      y: Math.floor(i / 7) * 400,
      width: 470,
      height: 260 + (i % 4) * 50,
      kind: i % 10 === 9 ? "GVL" : "Function Block"
    })
  );
  const edges50: CanvasEdgeModel[] = [];
  for (let i = 0; i < 49; i++) {
    edges50.push(makeEdge(`e_${i}`, cards50[i].uri, cards50[Math.min(49, i + 1 + (i % 3))].uri, 2 + (i % 10)));
    if (i % 5 === 0 && i + 7 < 50) {
      edges50.push(makeEdge(`ec_${i}`, cards50[i].uri, cards50[i + 7].uri, 4));
    }
  }
  edges50.push(makeEdge("cyc_1", cards50[12].uri, cards50[4].uri, 3));
  edges50.push(makeEdge("cyc_2", cards50[30].uri, cards50[18].uri, 6));

  // Warm JIT once, then measure median of 10 runs
  const first = computeAutoLayout(cards50, edges50);
  assertNoOverlaps(cards50, first, "50-node");

  const runs: number[] = [];
  for (let r = 0; r < 10; r++) {
    const t0 = performance.now();
    computeAutoLayout(cards50, edges50);
    runs.push(performance.now() - t0);
  }
  const sorted = [...runs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median < 5, `Expected 50-node layout median < 5ms, got ${median.toFixed(3)}ms`);
});
