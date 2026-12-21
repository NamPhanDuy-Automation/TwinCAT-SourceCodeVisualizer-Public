import type { CanvasEdgeModel, EdgeOccurrenceDto } from "../types.ts";

export interface EdgeRefsPopoverOptions {
  onSelectOccurrence: (edge: CanvasEdgeModel, occ: EdgeOccurrenceDto) => void;
}

export class EdgeRefsPopover {
  private readonly el: HTMLElement;
  private readonly onSelectOccurrence: (edge: CanvasEdgeModel, occ: EdgeOccurrenceDto) => void;
  private isOpen = false;

  constructor(options: EdgeRefsPopoverOptions) {
    this.onSelectOccurrence = options.onSelectOccurrence;
    this.el = document.createElement("div");
    this.el.className = "tc-edge-refs-popover tc-scrollable";
    this.el.setAttribute("role", "menu");
    this.el.style.display = "none";
    document.body.appendChild(this.el);

    this.el.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });

    window.addEventListener("mousedown", (e) => {
      if (!this.isOpen) return;
      if (!this.el.contains(e.target as Node)) {
        this.hide();
      }
    });
  }

  show(edge: CanvasEdgeModel, anchorRect: DOMRect): void {
    const occurrences = edge.occurrences ?? [];
    if (occurrences.length <= 1) {
      this.hide();
      return;
    }

    this.el.replaceChildren();
    for (const occ of occurrences) {
      const isActive =
        edge.anchorLine === occ.anchorLine &&
        edge.label.toLowerCase() === occ.label.toLowerCase();

      const row = document.createElement("button");
      row.type = "button";
      row.setAttribute("role", "menuitem");
      row.className = isActive ? "tc-edge-refs-row is-active" : "tc-edge-refs-row";

      const dot = document.createElement("span");
      dot.className = "tc-edge-refs-dot";
      dot.setAttribute("aria-hidden", "true");

      const lineSpan = document.createElement("span");
      lineSpan.className = "tc-edge-refs-line";
      lineSpan.textContent = `L${occ.anchorLine + 1}`;

      const nameSpan = document.createElement("span");
      nameSpan.className = "tc-edge-refs-name";
      nameSpan.textContent = occ.label;
      nameSpan.title = occ.label;

      const roleSpan = document.createElement("span");
      roleSpan.className = "tc-edge-refs-role";
      roleSpan.textContent = occ.role.toUpperCase();

      row.appendChild(dot);
      row.appendChild(lineSpan);
      row.appendChild(nameSpan);
      row.appendChild(roleSpan);

      row.addEventListener("click", (e) => {
        e.stopPropagation();
        this.hide();
        this.onSelectOccurrence(edge, occ);
      });

      this.el.appendChild(row);
    }

    this.el.style.display = "block";
    this.isOpen = true;

    const popRect = this.el.getBoundingClientRect();
    const bottomLimit = window.innerHeight - 28;
    const left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, anchorRect.left));
    const preferredTop =
      anchorRect.bottom + 4 + popRect.height > bottomLimit
        ? anchorRect.top - popRect.height - 4
        : anchorRect.bottom + 4;
    const top = Math.max(8, Math.min(bottomLimit - popRect.height, preferredTop));

    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  hide(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.el.style.display = "none";
  }

  getIsOpen(): boolean {
    return this.isOpen;
  }
}
