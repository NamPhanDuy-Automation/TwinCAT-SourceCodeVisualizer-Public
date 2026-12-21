import type { ReferenceMatchDto } from "../types.ts";

export interface ReferencesPanelCallbacks {
  onOpenMatch: (match: ReferenceMatchDto) => void;
  onOpenAll: (matches: ReferenceMatchDto[]) => void;
  onResize?: () => void;
}

export class ReferencesPanel {
  readonly el: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly filterInput: HTMLInputElement;
  private readonly listEl: HTMLElement;
  private readonly callbacks: ReferencesPanelCallbacks;
  private matches: ReferenceMatchDto[] = [];
  private currentHeight = 185;

  constructor(hostEl: HTMLElement, callbacks: ReferencesPanelCallbacks) {
    this.callbacks = callbacks;

    this.el = document.createElement("div");
    this.el.className = "tc-refs-panel";
    this.el.style.display = "none";

    const resizer = document.createElement("div");
    resizer.className = "tc-refs-resizer";
    resizer.title = "Drag to resize References drawer";
    this.bindResizer(resizer);

    const header = document.createElement("div");
    header.className = "tc-refs-header";

    this.titleEl = document.createElement("span");
    this.titleEl.className = "tc-refs-title";
    this.titleEl.textContent = "References";

    this.filterInput = document.createElement("input");
    this.filterInput.type = "search";
    this.filterInput.className = "tc-refs-filter";
    this.filterInput.placeholder = "Filter callers or snippet...";
    this.filterInput.addEventListener("input", () => this.renderList());

    const actions = document.createElement("div");
    actions.className = "tc-refs-actions";

    const openAllBtn = document.createElement("button");
    openAllBtn.type = "button";
    openAllBtn.className = "tc-btn";
    openAllBtn.textContent = "Open All on Canvas";
    openAllBtn.addEventListener("click", () => this.callbacks.onOpenAll(this.getFiltered()));

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tc-btn";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => this.hide());

    actions.appendChild(openAllBtn);
    actions.appendChild(closeBtn);

    header.appendChild(this.titleEl);
    header.appendChild(this.filterInput);
    header.appendChild(actions);

    this.listEl = document.createElement("div");
    this.listEl.className = "tc-refs-list tc-scrollable";

    this.el.appendChild(resizer);
    this.el.appendChild(header);
    this.el.appendChild(this.listEl);
    hostEl.appendChild(this.el);

    window.addEventListener("resize", () => {
      if (this.el.style.display !== "none") {
        this.applyHeight(this.currentHeight);
        this.callbacks.onResize?.();
      }
    });
  }

  show(targetLabel: string, matches: ReferenceMatchDto[]): void {
    this.matches = matches;
    this.filterInput.value = "";
    this.titleEl.textContent = `References for ${targetLabel} (${matches.length})`;
    this.renderList();
    this.applyHeight(this.currentHeight);
    this.el.style.display = "flex";
    this.callbacks.onResize?.();
  }

  hide(): void {
    this.el.style.display = "none";
    this.callbacks.onResize?.();
  }

  private applyHeight(requestedHeight: number): void {
    const maxH = Math.max(140, Math.floor(window.innerHeight * 0.7));
    this.currentHeight = Math.max(100, Math.min(maxH, Math.round(requestedHeight)));
    this.el.style.flex = `0 0 ${this.currentHeight}px`;
    this.el.style.height = `${this.currentHeight}px`;
  }

  private bindResizer(resizer: HTMLElement): void {
    resizer.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const startY = e.clientY;
      const startHeight = this.el.getBoundingClientRect().height || this.currentHeight;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      resizer.classList.add("is-dragging");
      document.body.style.cursor = "ns-resize";
      document.body.style.userSelect = "none";

      const onMove = (ev: MouseEvent) => {
        if (ev.buttons === 0) {
          onUp();
          return;
        }
        this.applyHeight(startHeight + (startY - ev.clientY));
        this.callbacks.onResize?.();
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        resizer.classList.remove("is-dragging");
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        this.callbacks.onResize?.();
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    });
  }

  private getFiltered(): ReferenceMatchDto[] {
    const q = this.filterInput.value.trim().toLowerCase();
    if (!q) return this.matches;
    return this.matches.filter(
      (m) =>
        m.callerName.toLowerCase().includes(q) ||
        m.callerKind.toLowerCase().includes(q) ||
        m.snippet.toLowerCase().includes(q)
    );
  }

  private renderList(): void {
    this.listEl.innerHTML = "";
    const items = this.getFiltered();
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tc-refs-empty";
      empty.textContent = "No references found.";
      this.listEl.appendChild(empty);
      return;
    }

    for (const m of items) {
      const row = document.createElement("div");
      row.className = "tc-ref-row";

      const kind = document.createElement("span");
      kind.className = "tc-ref-kind";
      kind.textContent = m.callerKind;

      const caller = document.createElement("span");
      caller.className = "tc-ref-caller";
      caller.textContent = m.callerName;

      const line = document.createElement("span");
      line.className = "tc-ref-line";
      line.textContent = `Line ${m.line}`;
      line.title = `Physical XML line ${m.physicalLine}`;

      const snippet = document.createElement("span");
      snippet.className = "tc-ref-snippet";
      snippet.textContent = m.snippet;

      row.appendChild(kind);
      row.appendChild(caller);
      row.appendChild(line);
      row.appendChild(snippet);

      row.addEventListener("click", () => this.callbacks.onOpenMatch(m));
      this.listEl.appendChild(row);
    }
  }
}
