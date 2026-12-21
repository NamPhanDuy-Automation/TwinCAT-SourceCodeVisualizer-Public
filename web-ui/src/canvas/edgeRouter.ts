export interface EdgeCardBox {
  uri: string;
  x: number;
  y: number;
  width: number;
  height: number;
  bodyTop?: number;
  bodyBottom?: number;
  getLineAnchorY(line: number): number | null;
  getMemberAnchorY?(targetUri: string): number | null;
}

export interface Pt {
  x: number;
  y: number;
}

export type DragAxis = "x" | "y";
export type PortSide = "left" | "right" | "top" | "bottom";

export interface DraggableSegment {
  axis: DragAxis;
  p1: Pt;
  p2: Pt;
}

export interface RoutedEdgeGeometry {
  d: string;
  midX: number;
  midY: number;
  points?: Pt[];
  bezier?: [Pt, Pt, Pt, Pt];
  draggableSegment?: DraggableSegment;
  srcSide?: PortSide;
  dstSide?: PortSide;
  autoCoord: number;
  appliedCoord: number;
  minCoord: number;
  maxCoord: number;
}

export function buildRoundedOrthogonalPath(pts: Array<{ x: number; y: number }>, radius = 6): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];

    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;

    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const r = Math.min(radius, len1 / 2, len2 / 2);

    if (r < 1) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }

    const ax = curr.x - (v1x / len1) * r;
    const ay = curr.y - (v1y / len1) * r;
    const bx = curr.x + (v2x / len2) * r;
    const by = curr.y + (v2y / len2) * r;

    d += ` L ${ax} ${ay} Q ${curr.x} ${curr.y} ${bx} ${by}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
