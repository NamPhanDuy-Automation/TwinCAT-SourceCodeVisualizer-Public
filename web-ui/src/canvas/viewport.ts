export interface CardWorldRect {
  uri: string;
  title: string;
  selected: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export interface MarqueeWorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 2.5;
const LOD_COMPACT_THRESHOLD = 0.45;
const TRANSFORM_SETTLE_MS = 120;
const ZOOM_SNAP_ONE_EPSILON = 0.04;
const MINIMAP_WORLD_PADDING = 120;
const MINIMAP_SAFETY_MARGIN = 80;
const MINIMAP_MIN_VIEWPORT_RATIO = 1.25;
const MINIMAP_VIEWPORT_MIN_HIT = 12;

interface MinimapProjection {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

interface MinimapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export class CanvasViewport {
  readonly rootEl: HTMLElement;
  readonly worldEl: HTMLElement;
  readonly cardsLayerEl: HTMLElement;
  private readonly minimapWrap: HTMLElement;
  private readonly minimapCanvas: HTMLCanvasElement;
  private readonly minimapCtx: CanvasRenderingContext2D;
  private readonly marqueeEl: HTMLElement;

  private state: ViewportState = { x: 40, y: 60, zoom: 1 };
  private onTransformChange?: (state: ViewportState, isCompact: boolean) => void;
  private onBackgroundClick?: () => void;
  private onMarqueeSelect?: (rect: MarqueeWorldRect, additive: boolean) => void;
  private getCardRects: () => CardWorldRect[] = () => [];
  private isPanning = false;
  private panStartedOnEmpty = false;
  private panStartX = 0;
  private panStartY = 0;
  private panOriginX = 0;
  private panOriginY = 0;
  private isMarquee = false;
  private marqueeAdditive = false;
  private marqueeStartX = 0;
  private marqueeStartY = 0;
  private marqueeCurrX = 0;
  private marqueeCurrY = 0;
  private isMinimapDragging = false;
  private minimapProjection: MinimapProjection | null = null;
  private minimapDragSnapshot: MinimapProjection | null = null;
  private minimapViewportRect: MinimapRect | null = null;
  private minimapGrabOffsetWorld = { x: 0, y: 0 };
  private minimapActivePointerId: number | null = null;
  private minimapPendingClient: { x: number; y: number } | null = null;
  private minimapRafHandle: number | null = null;
  private wheelSettleTimer: number | null = null;

  constructor(
    hostEl: HTMLElement,
    onTransformChange?: (state: ViewportState, isCompact: boolean) => void,
    onBackgroundClick?: () => void,
    onMarqueeSelect?: (rect: MarqueeWorldRect, additive: boolean) => void
  ) {
    this.onTransformChange = onTransformChange;
    this.onBackgroundClick = onBackgroundClick;
    this.onMarqueeSelect = onMarqueeSelect;

    this.rootEl = document.createElement("div");
    this.rootEl.className = "tc-viewport";
    this.rootEl.dataset.lod = "full";

    this.worldEl = document.createElement("div");
    this.worldEl.className = "tc-world";

    this.cardsLayerEl = document.createElement("div");
    this.cardsLayerEl.className = "tc-cards-layer";
    this.worldEl.appendChild(this.cardsLayerEl);

    this.minimapWrap = document.createElement("div");
    this.minimapWrap.className = "tc-minimap";
    this.minimapCanvas = document.createElement("canvas");
    this.minimapWrap.appendChild(this.minimapCanvas);
    this.minimapCtx = this.minimapCanvas.getContext("2d")!;

    this.marqueeEl = document.createElement("div");
    this.marqueeEl.className = "tc-marquee-box";
    this.marqueeEl.style.display = "none";

    this.rootEl.appendChild(this.worldEl);
    this.rootEl.appendChild(this.marqueeEl);
    this.rootEl.appendChild(this.minimapWrap);
    hostEl.appendChild(this.rootEl);

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this.renderMinimap());
      ro.observe(this.rootEl);
      ro.observe(this.minimapWrap);
    }
    window.addEventListener("resize", () => this.renderMinimap());

    this.bindEvents();
    this.applyTransform(false);
  }

  setCardRectProvider(provider: () => CardWorldRect[]): void {
    this.getCardRects = provider;
    this.renderMinimap();
  }

  getState(): ViewportState {
    return { ...this.state };
  }

  getMinimapDebugState(): {
    projection: MinimapProjection | null;
    viewportRect: MinimapRect | null;
    isDragging: boolean;
  } {
    return {
      projection: this.minimapProjection ? { ...this.minimapProjection } : null,
      viewportRect: this.minimapViewportRect ? { ...this.minimapViewportRect } : null,
      isDragging: this.isMinimapDragging
    };
  }

  isCompactLod(): boolean {
    return this.state.zoom < LOD_COMPACT_THRESHOLD;
  }

  setState(next: Partial<ViewportState>): void {
    if (typeof next.x === "number" && Number.isFinite(next.x)) this.state.x = next.x;
    if (typeof next.y === "number" && Number.isFinite(next.y)) this.state.y = next.y;
    if (typeof next.zoom === "number" && Number.isFinite(next.zoom)) {
      this.state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next.zoom));
    }
    this.clearWheelSettleTimer();
    this.applyTransform(false);
  }

  setScaleCentered(nextScale: number): void {
    if (!Number.isFinite(nextScale) || nextScale <= 0) return;
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextScale));
    const vpRect = this.rootEl.getBoundingClientRect();
    const cx = vpRect.width > 0 ? vpRect.width / 2 : 0;
    const cy = vpRect.height > 0 ? vpRect.height / 2 : 0;
    const worldX = (cx - this.state.x) / this.state.zoom;
    const worldY = (cy - this.state.y) / this.state.zoom;
    this.state.zoom = clamped;
    this.state.x = cx - worldX * clamped;
    this.state.y = cy - worldY * clamped;
    this.clearWheelSettleTimer();
    this.applyTransform(false);
  }

  screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.rootEl.getBoundingClientRect();
    return {
      x: (clientX - rect.left - this.state.x) / this.state.zoom,
      y: (clientY - rect.top - this.state.y) / this.state.zoom
    };
  }

  focusRect(rect: { x: number; y: number; width: number; height: number }, targetZoom?: number): void {
    const vpRect = this.rootEl.getBoundingClientRect();
    if (vpRect.width <= 0 || vpRect.height <= 0) return;
    const z = targetZoom ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom)) : Math.max(0.75, this.state.zoom);
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    this.state.zoom = z;
    this.state.x = vpRect.width / 2 - cx * z;
    this.state.y = vpRect.height / 2 - cy * z;
    if (rect.y * z + this.state.y < 60) {
      this.state.y = 60 - rect.y * z;
    }
    this.clearWheelSettleTimer();
    this.applyTransform(false);
  }

  fitAll(padding = 48): void {
    const rects = this.getCardRects();
    const vpRect = this.rootEl.getBoundingClientRect();
    const padTop = Math.max(60, padding);
    if (rects.length === 0 || vpRect.width <= 0 || vpRect.height <= 0) {
      this.setState({ x: 40, y: padTop, zoom: 1 });
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.width);
      maxY = Math.max(maxY, r.y + r.height);
    }

    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const availW = Math.max(120, vpRect.width - padding * 2);
    const availH = Math.max(120, vpRect.height - padTop - padding);
    const zoom = Math.max(MIN_ZOOM, Math.min(1.05, Math.min(availW / contentW, availH / contentH)));
    const x = padding + (availW - contentW * zoom) / 2 - minX * zoom;
    const y = padTop + (availH - contentH * zoom) / 2 - minY * zoom;

    this.state = { x, y, zoom };
    this.clearWheelSettleTimer();
    this.applyTransform(false);
  }

  private computeMinimapProjection(
    rects: readonly CardWorldRect[],
    vpRect: DOMRect,
    w: number,
    h: number
  ): MinimapProjection {
    let cardsMinX = Infinity;
    let cardsMinY = Infinity;
    let cardsMaxX = -Infinity;
    let cardsMaxY = -Infinity;

    for (const r of rects) {
      cardsMinX = Math.min(cardsMinX, r.x);
      cardsMinY = Math.min(cardsMinY, r.y);
      cardsMaxX = Math.max(cardsMaxX, r.x + r.width);
      cardsMaxY = Math.max(cardsMaxY, r.y + r.height);
    }

    // 1. Expand open cards bounds by 120px on all 4 sides
    cardsMinX -= MINIMAP_WORLD_PADDING;
    cardsMinY -= MINIMAP_WORLD_PADDING;
    cardsMaxX += MINIMAP_WORLD_PADDING;
    cardsMaxY += MINIMAP_WORLD_PADDING;

    // 2. Current viewport rectangle in world coordinates
    const viewMinX = -this.state.x / this.state.zoom;
    const viewMinY = -this.state.y / this.state.zoom;
    const viewW = vpRect.width / this.state.zoom;
    const viewH = vpRect.height / this.state.zoom;
    const viewMaxX = viewMinX + viewW;
    const viewMaxY = viewMinY + viewH;

    // 3. Union(cardsBounds, viewportRect) + 80px safety margin on all 4 sides
    let minX = Math.min(cardsMinX, viewMinX) - MINIMAP_SAFETY_MARGIN;
    let minY = Math.min(cardsMinY, viewMinY) - MINIMAP_SAFETY_MARGIN;
    let maxX = Math.max(cardsMaxX, viewMaxX) + MINIMAP_SAFETY_MARGIN;
    let maxY = Math.max(cardsMaxY, viewMaxY) + MINIMAP_SAFETY_MARGIN;

    // 4. Guarantee worldBounds is at least 1.25x the viewport size so single-card 100% zoom fits cleanly
    const minSpanX = viewW * MINIMAP_MIN_VIEWPORT_RATIO;
    const minSpanY = viewH * MINIMAP_MIN_VIEWPORT_RATIO;
    const curSpanX = maxX - minX;
    const curSpanY = maxY - minY;
    if (curSpanX < minSpanX) {
      const extra = (minSpanX - curSpanX) / 2;
      minX -= extra;
      maxX += extra;
    }
    if (curSpanY < minSpanY) {
      const extra = (minSpanY - curSpanY) / 2;
      minY -= extra;
      maxY += extra;
    }

    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const scale = Math.min(Math.max(0.001, w - 12) / spanX, Math.max(0.001, h - 12) / spanY);
    const offsetX = (w - spanX * scale) / 2;
    const offsetY = (h - spanY * scale) / 2;

    return { minX, minY, maxX, maxY, scale, offsetX, offsetY, width: w, height: h };
  }

  renderMinimap(): void {
    const cssRect = this.minimapCanvas.getBoundingClientRect();
    const w = cssRect.width;
    const h = cssRect.height;
    if (w <= 0 || h <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const backingW = Math.max(1, Math.round(w * dpr));
    const backingH = Math.max(1, Math.round(h * dpr));
    if (this.minimapCanvas.width !== backingW || this.minimapCanvas.height !== backingH) {
      this.minimapCanvas.width = backingW;
      this.minimapCanvas.height = backingH;
    }

    const ctx = this.minimapCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const rects = this.getCardRects();
    const vpRect = this.rootEl.getBoundingClientRect();
    if (rects.length === 0 || vpRect.width <= 0 || vpRect.height <= 0) {
      this.minimapProjection = null;
      this.minimapViewportRect = null;
      return;
    }

    // Freeze projection snapshot while dragging so card scale/positions never drift or zoom
    const proj =
      this.isMinimapDragging && this.minimapDragSnapshot
        ? this.minimapDragSnapshot
        : this.computeMinimapProjection(rects, vpRect, w, h);

    if (!this.isMinimapDragging) {
      this.minimapProjection = proj;
    }

    const { minX, minY, scale, offsetX, offsetY } = proj;

    const rootStyle = getComputedStyle(document.documentElement);
    const nodeFill = rootStyle.getPropertyValue("--tc-minimap-node-fill").trim() || "rgba(212, 212, 212, 0.14)";
    const nodeStroke = rootStyle.getPropertyValue("--tc-minimap-node-stroke").trim() || "#5A5A5E";
    const accentTintSubtle = rootStyle.getPropertyValue("--tc-accent-tint-subtle").trim() || "rgba(0, 122, 204, 0.10)";

    const drawNodeRect = (r: CardWorldRect, strokeColor: string) => {
      const rx = offsetX + (r.x - minX) * scale;
      const ry = offsetY + (r.y - minY) * scale;
      const rw = Math.max(4, r.width * scale);
      const rh = Math.max(3, r.height * scale);
      ctx.fillStyle = nodeFill;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1;
      ctx.strokeRect(
        Math.round(rx) + 0.5,
        Math.round(ry) + 0.5,
        Math.max(3, Math.round(rw) - 1),
        Math.max(2, Math.round(rh) - 1)
      );
    };

    for (const r of rects) {
      if (!r.selected) drawNodeRect(r, nodeStroke);
    }
    for (const r of rects) {
      if (r.selected) drawNodeRect(r, "#007ACC");
    }

    // Viewport rectangle (clipped inside minimap bounds; never rescales the minimap)
    const viewWorldX = -this.state.x / this.state.zoom;
    const viewWorldY = -this.state.y / this.state.zoom;
    const viewWorldW = vpRect.width / this.state.zoom;
    const viewWorldH = vpRect.height / this.state.zoom;

    const vx = offsetX + (viewWorldX - minX) * scale;
    const vy = offsetY + (viewWorldY - minY) * scale;
    const vw = viewWorldW * scale;
    const vh = viewWorldH * scale;
    this.minimapViewportRect = { x: vx, y: vy, w: vw, h: vh };

    // Clamp rendered blue rectangle inside the canvas boundary so its 1px border is never cut
    const drawLeft = Math.max(0.5, Math.min(w - 1.5, vx));
    const drawTop = Math.max(0.5, Math.min(h - 1.5, vy));
    const drawRight = Math.max(drawLeft + 1, Math.min(w - 0.5, vx + vw));
    const drawBottom = Math.max(drawTop + 1, Math.min(h - 0.5, vy + vh));
    const drawW = Math.max(1, drawRight - drawLeft);
    const drawH = Math.max(1, drawBottom - drawTop);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    ctx.fillStyle = accentTintSubtle;
    ctx.fillRect(drawLeft, drawTop, drawW, drawH);
    ctx.strokeStyle = "#007ACC";
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(drawLeft) + 0.5,
      Math.round(drawTop) + 0.5,
      Math.max(1, Math.round(drawW) - 1),
      Math.max(1, Math.round(drawH) - 1)
    );
    ctx.restore();
  }

  private snapToDevicePixel(value: number): number {
    const dpr = window.devicePixelRatio || 1;
    return Math.round(value * dpr) / dpr;
  }

  private clearWheelSettleTimer(): void {
    if (this.wheelSettleTimer !== null) {
      window.clearTimeout(this.wheelSettleTimer);
      this.wheelSettleTimer = null;
    }
  }

  private scheduleWheelSettle(): void {
    this.clearWheelSettleTimer();
    this.wheelSettleTimer = window.setTimeout(() => {
      this.wheelSettleTimer = null;
      this.applyTransform(false);
    }, TRANSFORM_SETTLE_MS);
  }

  private applyTransform(interacting = false): void {
    const isInteracting =
      interacting || this.isPanning || this.isMinimapDragging || this.wheelSettleTimer !== null;
    this.worldEl.classList.toggle("is-transforming", isInteracting);

    let gx = this.state.x;
    let gy = this.state.y;
    if (isInteracting) {
      this.worldEl.style.transform = `translate3d(${this.state.x}px, ${this.state.y}px, 0) scale(${this.state.zoom})`;
    } else {
      const tx = this.snapToDevicePixel(this.state.x);
      const ty = this.snapToDevicePixel(this.state.y);
      this.worldEl.style.transform =
        this.state.zoom === 1
          ? `translate(${tx}px, ${ty}px)`
          : `translate(${tx}px, ${ty}px) scale(${this.state.zoom})`;
      gx = tx;
      gy = ty;
    }

    const isCompact = this.isCompactLod();
    this.rootEl.dataset.lod = isCompact ? "compact" : "full";
    this.rootEl.style.setProperty("--tc-zoom", String(Number(this.state.zoom.toFixed(4))));

    const gridStep = Math.max(8, 24 * this.state.zoom);
    this.rootEl.style.backgroundSize = `${gridStep}px ${gridStep}px`;
    this.rootEl.style.backgroundPosition = `${gx}px ${gy}px`;

    this.renderMinimap();
    this.onTransformChange?.(this.getState(), isCompact);
  }

  private bindEvents(): void {
    // Wheel: Hover-to-Scroll over scrollable code cards; Ctrl+Wheel or empty canvas zooms
    this.rootEl.addEventListener(
      "wheel",
      (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest(".tc-canvas-controls, .tc-minimap")) return;
        if (!e.ctrlKey && !e.metaKey && target) {
          const scrollable = target.closest(".tc-scrollable") as HTMLElement | null;
          if (scrollable && scrollable.scrollHeight > scrollable.clientHeight + 1) {
            return;
          }
        }

        e.preventDefault();
        const vpRect = this.rootEl.getBoundingClientRect();
        const mouseX = e.clientX - vpRect.left;
        const mouseY = e.clientY - vpRect.top;

        const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
        let nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.state.zoom * factor));
        if (Math.abs(nextZoom - 1) <= ZOOM_SNAP_ONE_EPSILON) {
          nextZoom = 1;
        }
        if (nextZoom === this.state.zoom) return;

        const worldX = (mouseX - this.state.x) / this.state.zoom;
        const worldY = (mouseY - this.state.y) / this.state.zoom;

        this.state.zoom = nextZoom;
        this.state.x = mouseX - worldX * nextZoom;
        this.state.y = mouseY - worldY * nextZoom;
        this.scheduleWheelSettle();
        this.applyTransform(true);
      },
      { passive: false }
    );

    // Marquee (Shift+Left-Drag) or Pan (middle mouse anywhere / left mouse on empty canvas)
    this.rootEl.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".tc-minimap, .tc-canvas-controls")) return;

      if (e.button === 0 && e.shiftKey) {
        if (target?.closest("button, .tc-badge.is-clickable")) return;
        e.preventDefault();
        e.stopPropagation();
        const vpRect = this.rootEl.getBoundingClientRect();
        this.isMarquee = true;
        this.marqueeAdditive = e.ctrlKey || e.metaKey;
        this.marqueeStartX = e.clientX - vpRect.left;
        this.marqueeStartY = e.clientY - vpRect.top;
        this.marqueeCurrX = this.marqueeStartX;
        this.marqueeCurrY = this.marqueeStartY;
        this.rootEl.classList.add("is-marquee");
        this.updateMarqueeVisual();
        this.marqueeEl.style.display = "block";
        return;
      }

      const isEmptyCanvas =
        target === this.rootEl ||
        target === this.worldEl ||
        target === this.cardsLayerEl ||
        Boolean(target?.classList.contains("tc-edges-bg"));

      if (e.button === 1 || (e.button === 0 && isEmptyCanvas)) {
        e.preventDefault();
        this.isPanning = true;
        this.panStartedOnEmpty = e.button === 0 && isEmptyCanvas;
        this.panStartX = e.clientX;
        this.panStartY = e.clientY;
        this.panOriginX = this.state.x;
        this.panOriginY = this.state.y;
        this.rootEl.classList.add("is-panning");
      }
    });

    window.addEventListener("mousemove", (e) => {
      if ((this.isMarquee || this.isPanning) && e.buttons === 0) {
        this.cancelInteractions();
        return;
      }
      if (this.isMarquee) {
        const vpRect = this.rootEl.getBoundingClientRect();
        this.marqueeCurrX = Math.max(0, Math.min(vpRect.width, e.clientX - vpRect.left));
        this.marqueeCurrY = Math.max(0, Math.min(vpRect.height, e.clientY - vpRect.top));
        this.updateMarqueeVisual();
      } else if (this.isPanning) {
        this.state.x = this.panOriginX + (e.clientX - this.panStartX);
        this.state.y = this.panOriginY + (e.clientY - this.panStartY);
        this.applyTransform(true);
      }
    });

    window.addEventListener("blur", () => {
      this.cancelInteractions();
    });

    window.addEventListener("mouseup", (e) => {
      if (this.isMarquee) {
        this.isMarquee = false;
        this.marqueeEl.style.display = "none";
        this.rootEl.classList.remove("is-marquee");
        const left = Math.min(this.marqueeStartX, this.marqueeCurrX);
        const top = Math.min(this.marqueeStartY, this.marqueeCurrY);
        const right = Math.max(this.marqueeStartX, this.marqueeCurrX);
        const bottom = Math.max(this.marqueeStartY, this.marqueeCurrY);
        if (Math.max(right - left, bottom - top) >= 4) {
          const vpRect = this.rootEl.getBoundingClientRect();
          const p1 = this.screenToWorld(vpRect.left + left, vpRect.top + top);
          const p2 = this.screenToWorld(vpRect.left + right, vpRect.top + bottom);
          this.onMarqueeSelect?.(
            {
              minX: Math.min(p1.x, p2.x),
              minY: Math.min(p1.y, p2.y),
              maxX: Math.max(p1.x, p2.x),
              maxY: Math.max(p1.y, p2.y)
            },
            this.marqueeAdditive
          );
        }
        return;
      }

      const wasDragging = this.isPanning;
      const wasEmptyClick =
        this.panStartedOnEmpty &&
        this.isPanning &&
        Math.hypot(e.clientX - this.panStartX, e.clientY - this.panStartY) < 4;
      this.panStartedOnEmpty = false;
      if (this.isPanning) {
        this.isPanning = false;
        this.rootEl.classList.remove("is-panning");
      }
      if (wasDragging) {
        this.applyTransform(false);
      }
      if (wasEmptyClick) {
        this.onBackgroundClick?.();
      }
    });

    // Prevent background canvas mousedown/panning when interacting with Minimap
    this.minimapCanvas.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    this.minimapCanvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      if (!this.minimapProjection) {
        this.renderMinimap();
      }
      const proj = this.minimapProjection;
      if (!proj || proj.scale <= 0) return;

      const rect = this.minimapCanvas.getBoundingClientRect();
      const vpRect = this.rootEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || vpRect.width <= 0 || vpRect.height <= 0) return;

      // Freeze projection snapshot for the entire drag gesture
      this.minimapDragSnapshot = { ...proj };

      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const pointerWorldX = proj.minX + (mx - proj.offsetX) / proj.scale;
      const pointerWorldY = proj.minY + (my - proj.offsetY) / proj.scale;
      const viewportCenterWorldX = (vpRect.width / 2 - this.state.x) / this.state.zoom;
      const viewportCenterWorldY = (vpRect.height / 2 - this.state.y) / this.state.zoom;

      if (this.isPointInMinimapViewport(mx, my)) {
        // Grabbed inside the blue viewport rect: keep 1:1 offset without jumping
        this.minimapGrabOffsetWorld = {
          x: pointerWorldX - viewportCenterWorldX,
          y: pointerWorldY - viewportCenterWorldY
        };
      } else {
        // Clicked outside the blue viewport rect: jump center immediately, then allow dragging
        this.minimapGrabOffsetWorld = { x: 0, y: 0 };
        this.applyMinimapPanToClient(e.clientX, e.clientY);
      }

      this.isMinimapDragging = true;
      this.minimapActivePointerId = e.pointerId;
      this.minimapWrap.classList.add("is-dragging");
      try {
        this.minimapCanvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported in synthetic events
      }
    });

    this.minimapCanvas.addEventListener("pointermove", (e) => {
      e.stopPropagation();
      if (!this.isMinimapDragging) {
        const rect = this.minimapCanvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        this.minimapWrap.classList.toggle("is-hover-viewport", this.isPointInMinimapViewport(mx, my));
        return;
      }

      if (e.pointerId !== this.minimapActivePointerId) return;
      e.preventDefault();
      this.minimapPendingClient = { x: e.clientX, y: e.clientY };
      if (this.minimapRafHandle === null) {
        this.minimapRafHandle = requestAnimationFrame(() => {
          this.minimapRafHandle = null;
          const pt = this.minimapPendingClient;
          this.minimapPendingClient = null;
          if (pt && this.isMinimapDragging) {
            this.applyMinimapPanToClient(pt.x, pt.y);
          }
        });
      }
    });

    const onMinimapPointerEnd = (e: PointerEvent) => {
      if (e.pointerId !== this.minimapActivePointerId && this.isMinimapDragging) return;
      e.stopPropagation();
      this.finishMinimapDrag(e.pointerId);
    };

    this.minimapCanvas.addEventListener("pointerup", onMinimapPointerEnd);
    this.minimapCanvas.addEventListener("pointercancel", onMinimapPointerEnd);
    this.minimapCanvas.addEventListener("lostpointercapture", onMinimapPointerEnd);

    this.minimapCanvas.addEventListener("pointerleave", () => {
      if (!this.isMinimapDragging) {
        this.minimapWrap.classList.remove("is-hover-viewport");
      }
    });
  }

  private isPointInMinimapViewport(mx: number, my: number): boolean {
    const r = this.minimapViewportRect;
    if (!r) return false;
    const hitW = Math.max(MINIMAP_VIEWPORT_MIN_HIT, r.w);
    const hitH = Math.max(MINIMAP_VIEWPORT_MIN_HIT, r.h);
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    return mx >= cx - hitW / 2 && mx <= cx + hitW / 2 && my >= cy - hitH / 2 && my <= cy + hitH / 2;
  }

  private applyMinimapPanFrame(): void {
    // Fast 60fps pan path: strictly updates transform, dot-grid offset, and minimap viewport rect.
    // Never modifies zoom and never triggers onTransformChange (no OVG/A*/Left-Edge reroute during drag).
    this.worldEl.classList.add("is-transforming");
    this.worldEl.style.transform = `translate3d(${this.state.x}px, ${this.state.y}px, 0) scale(${this.state.zoom})`;
    this.rootEl.style.backgroundPosition = `${this.state.x}px ${this.state.y}px`;
    this.renderMinimap();
  }

  private applyMinimapPanToClient(clientX: number, clientY: number): void {
    const proj = this.minimapDragSnapshot ?? this.minimapProjection;
    if (!proj || proj.scale <= 0) return;

    const rect = this.minimapCanvas.getBoundingClientRect();
    const vpRect = this.rootEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || vpRect.width <= 0 || vpRect.height <= 0) return;

    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const pointerWorldX = proj.minX + (mx - proj.offsetX) / proj.scale;
    const pointerWorldY = proj.minY + (my - proj.offsetY) / proj.scale;
    const targetWorldX = pointerWorldX - this.minimapGrabOffsetWorld.x;
    const targetWorldY = pointerWorldY - this.minimapGrabOffsetWorld.y;

    // Strictly update pan (x, y); never modify zoom
    this.state.x = vpRect.width / 2 - targetWorldX * this.state.zoom;
    this.state.y = vpRect.height / 2 - targetWorldY * this.state.zoom;
    this.applyMinimapPanFrame();
  }

  private finishMinimapDrag(pointerId?: number): void {
    if (!this.isMinimapDragging) return;

    if (this.minimapRafHandle !== null) {
      cancelAnimationFrame(this.minimapRafHandle);
      this.minimapRafHandle = null;
    }
    const finalPt = this.minimapPendingClient;
    this.minimapPendingClient = null;
    if (finalPt) {
      this.applyMinimapPanToClient(finalPt.x, finalPt.y);
    }

    if (pointerId !== undefined) {
      try {
        if (this.minimapCanvas.hasPointerCapture?.(pointerId)) {
          this.minimapCanvas.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if capture was already released
      }
    }

    this.isMinimapDragging = false;
    this.minimapActivePointerId = null;
    this.minimapDragSnapshot = null;
    this.minimapWrap.classList.remove("is-dragging");
    this.applyTransform(false);
  }

  cancelInteractions(): void {
    if (this.isMarquee) {
      this.isMarquee = false;
      this.marqueeEl.style.display = "none";
      this.rootEl.classList.remove("is-marquee");
    }
    this.panStartedOnEmpty = false;
    if (this.isPanning) {
      this.isPanning = false;
      this.rootEl.classList.remove("is-panning");
      this.applyTransform(false);
    }
    if (this.isMinimapDragging) {
      this.finishMinimapDrag(this.minimapActivePointerId ?? undefined);
    }
  }

  private updateMarqueeVisual(): void {
    const left = Math.min(this.marqueeStartX, this.marqueeCurrX);
    const top = Math.min(this.marqueeStartY, this.marqueeCurrY);
    const width = Math.abs(this.marqueeCurrX - this.marqueeStartX);
    const height = Math.abs(this.marqueeCurrY - this.marqueeStartY);
    this.marqueeEl.style.left = `${left}px`;
    this.marqueeEl.style.top = `${top}px`;
    this.marqueeEl.style.width = `${width}px`;
    this.marqueeEl.style.height = `${height}px`;
  }
}
