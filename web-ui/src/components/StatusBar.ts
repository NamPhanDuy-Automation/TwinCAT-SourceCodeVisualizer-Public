import type { EdgeStyleMode } from "../types.ts";

export class StatusBar {
  readonly el: HTMLElement;
  private readonly solutionEl: HTMLElement;
  private readonly messageEl: HTMLElement;
  private readonly countsEl: HTMLElement;
  private readonly edgeModeEl: HTMLElement;
  private readonly zoomEl: HTMLElement;

  constructor(hostEl: HTMLElement) {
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

    this.setWorkspace(null, null);
    this.setCounts(0, 0);
    this.setEdgeStyle("smoothstep");
    this.setViewport(1, false);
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
    const pct = Math.round(zoom * 100);
    this.zoomEl.textContent = `${pct}% · ${isCompact ? "COMPACT" : "FULL"}`;
    this.zoomEl.classList.toggle("is-compact", isCompact);
  }
}
