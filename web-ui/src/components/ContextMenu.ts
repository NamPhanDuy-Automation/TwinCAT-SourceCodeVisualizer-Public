export type ContextMenuItem =
  | { type: "item"; label: string; onClick: () => void }
  | { type: "separator" };

export class ContextMenu {
  private readonly el: HTMLElement;

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "tc-context-menu";
    this.el.style.display = "none";
    document.body.appendChild(this.el);

    window.addEventListener("mousedown", (e) => {
      if (!this.el.contains(e.target as Node)) {
        this.hide();
      }
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.hide();
    });
  }

  show(x: number, y: number, items: ContextMenuItem[]): void {
    this.el.innerHTML = "";
    for (const item of items) {
      if (item.type === "separator") {
        const sep = document.createElement("div");
        sep.className = "tc-menu-sep";
        this.el.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tc-menu-item";
      btn.textContent = item.label;
      btn.addEventListener("click", () => {
        this.hide();
        item.onClick();
      });
      this.el.appendChild(btn);
    }

    this.el.style.display = "block";
    const rect = this.el.getBoundingClientRect();
    const clampedX = Math.max(6, Math.min(window.innerWidth - rect.width - 8, x));
    const clampedY = Math.max(6, Math.min(window.innerHeight - rect.height - 28, y));
    this.el.style.left = `${clampedX}px`;
    this.el.style.top = `${clampedY}px`;
  }

  hide(): void {
    this.el.style.display = "none";
  }
}
