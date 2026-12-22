import { MAX_ZOOM, MIN_ZOOM } from "../canvas/viewport.ts";
import type { EdgeStyleMode } from "../types.ts";

export interface StatusBarOptions {
  onSetZoomScale?: (nextScale: number) => void;
}

export class StatusBar {
  readonly el: HTMLElement;
  private readonly solutionEl: HTMLElement;
  private readonly messageEl: HTMLElement;
  private readonly countsEl: HTMLElement;
  private readonly edgeModeEl: HTMLElement;
  private readonly zoomEl: HTMLElement;
  private readonly zoomBtn: HTMLButtonElement;
  private readonly zoomInput: HTMLInputElement;
  private readonly lodEl: HTMLElement;
  private readonly onSetZoomScale?: (nextScale: number) => void;
  private currentZoom = 1;
  private isEditingZoom = false;
  private editFinished = false;

  constructor(hostEl: HTMLElement, options: StatusBarOptions = {}) {
    this.onSetZoomScale = options.onSetZoomScale;
    this.el = document.createElement("footer");
    this.el.className = "tc-statusbar";
    this.el.setAttribute("role", "status");
    this.el.setAttribute("aria-live", "polite");

    this.solutionEl = document.createElement("span");
    this.solutionEl.className = "tc-status-solution is-empty";

    const solSep = document.createElement("span");
    solSep.className = "tc-status-sep";
    solSep.setAttribute("aria-hidden", "true");

    this.messageEl = document.createElement("span");
    this.messageEl.className = "tc-status-message";
    this.setStatus("Ready");

    const telemetry = document.createElement("div");
    telemetry.className = "tc-status-telemetry";

    this.countsEl = document.createElement("span");
    this.countsEl.className = "tc-status-item";

    const sep1 = document.createElement("span");
    sep1.className = "tc-status-sep";
    sep1.setAttribute("aria-hidden", "true");

    this.edgeModeEl = document.createElement("span");
    this.edgeModeEl.className = "tc-status-item";

    const sep2 = document.createElement("span");
    sep2.className = "tc-status-sep";
    sep2.setAttribute("aria-hidden", "true");

    this.zoomEl = document.createElement("span");
    this.zoomEl.className = "tc-status-item tc-status-zoom";

    this.zoomBtn = document.createElement("button");
    this.zoomBtn.type = "button";
    this.zoomBtn.className = "tc-status-zoom-btn";
    this.zoomBtn.title = "Click to set zoom (%)";

    this.zoomInput = document.createElement("input");
    this.zoomInput.type = "text";
    this.zoomInput.className = "tc-status-zoom-input";
    this.zoomInput.inputMode = "decimal";
    this.zoomInput.setAttribute("aria-label", "Zoom percentage");
    this.zoomInput.hidden = true;

    this.lodEl = document.createElement("span");
    this.lodEl.className = "tc-status-lod";

    this.zoomEl.appendChild(this.zoomBtn);
    this.zoomEl.appendChild(this.zoomInput);
    this.zoomEl.appendChild(this.lodEl);

    telemetry.appendChild(this.countsEl);
    telemetry.appendChild(sep1);
    telemetry.appendChild(this.edgeModeEl);
    telemetry.appendChild(sep2);
    telemetry.appendChild(this.zoomEl);

    this.el.appendChild(this.solutionEl);
    this.el.appendChild(solSep);
    this.el.appendChild(this.messageEl);
    this.el.appendChild(telemetry);
    hostEl.appendChild(this.el);

    this.bindZoomEditor();
    this.setWorkspace(null, null);
    this.setCounts(0, 0);
    this.setEdgeStyle("smoothstep");
    this.setViewport(1, false);
  }

  private bindZoomEditor(): void {
    this.zoomBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    this.zoomBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.enterZoomEdit();
    });

    this.zoomInput.addEventListener("mousedown", (e) => e.stopPropagation());
    this.zoomInput.addEventListener("keyup", (e) => e.stopPropagation());
    this.zoomInput.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        this.commitZoomEdit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.cancelZoomEdit();
      }
    });
    this.zoomInput.addEventListener("blur", () => {
      if (this.isEditingZoom && !this.editFinished) {
        this.commitZoomEdit();
      }
    });
  }

  private enterZoomEdit(): void {
    if (this.isEditingZoom) return;
    this.isEditingZoom = true;
    this.editFinished = false;
    this.zoomBtn.hidden = true;
    this.zoomInput.hidden = false;
    this.zoomInput.value = String(Math.round(this.currentZoom * 100));
    this.zoomInput.focus();
    this.zoomInput.select();
  }

  private exitZoomEdit(): void {
    this.isEditingZoom = false;
    this.editFinished = true;
    this.zoomInput.hidden = true;
    this.zoomBtn.hidden = false;
  }

  private cancelZoomEdit(): void {
    if (!this.isEditingZoom) return;
    this.exitZoomEdit();
  }

  private commitZoomEdit(): void {
    if (!this.isEditingZoom) return;
    const raw = this.zoomInput.value.trim();
    this.exitZoomEdit();
    const match = raw.match(/^([0-9]+(?:\.[0-9]+)?)\s*%?$/);
    if (!match) return;
    const pct = Number(match[1]);
    if (!Number.isFinite(pct) || pct <= 0) return;
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pct / 100));
    this.onSetZoomScale?.(clamped);
  }

  setWorkspace(name?: string | null, fullPath?: string | null): void {
    const trimmed = name?.trim() ?? "";
    if (trimmed) {
      this.solutionEl.textContent = `Solution: ${trimmed}`;
      this.solutionEl.title = fullPath?.trim() || trimmed;
      this.solutionEl.classList.remove("is-empty");
    } else {
      this.solutionEl.textContent = "No solution loaded";
      this.solutionEl.title = "No solution or project loaded";
      this.solutionEl.classList.add("is-empty");
    }
  }

  setStatus(text: string): void {
    const value = text.trim() || "Ready";
    this.messageEl.textContent = value;
    this.messageEl.title = value;
  }

  setCounts(nodeCount: number, edgeCount: number): void {
    const nodeUnit = nodeCount === 1 ? "node" : "nodes";
    const edgeUnit = edgeCount === 1 ? "edge" : "edges";
    this.countsEl.textContent = `${nodeCount} ${nodeUnit} · ${edgeCount} ${edgeUnit}`;
  }

  setEdgeStyle(style: EdgeStyleMode): void {
    this.edgeModeEl.textContent = style === "bezier" ? "Bezier" : "SmoothStep";
  }

  setViewport(zoom: number, isCompact: boolean): void {
    this.currentZoom = zoom;
    const pct = Math.round(zoom * 100);
    this.zoomBtn.textContent = `${pct}%`;
    this.lodEl.textContent = ` · ${isCompact ? "COMPACT" : "FULL"}`;
    this.zoomEl.classList.toggle("is-compact", isCompact);
  }
}
