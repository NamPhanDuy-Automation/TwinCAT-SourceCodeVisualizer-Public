export interface CanvasControlsCallbacks {
  onFitAll: () => void;
  onAutoLayout: () => void;
  onJumpNode: (uri: string) => void;
  onSaveCanvas: () => void;
  onLoadCanvas: () => void;
  onClearView: () => void;
}

export class CanvasControls {
  readonly el: HTMLElement;
  private readonly nodesWrap: HTMLElement;
  private readonly nodesTrigger: HTMLButtonElement;
  private readonly nodesMenu: HTMLElement;
  private readonly cb: CanvasControlsCallbacks;
  private nodes: Array<{ uri: string; title: string }> = [];
  private selectedUri: string | null = null;
  private isOpen = false;

  constructor(hostEl: HTMLElement, cb: CanvasControlsCallbacks) {
    this.cb = cb;
    this.el = document.createElement("div");
    this.el.className = "tc-canvas-controls";
    this.el.setAttribute("role", "toolbar");
    this.el.setAttribute("aria-label", "Canvas controls");

    const addBtn = (
      parent: HTMLElement,
      text: string,
      title: string,
      onClick: () => void,
      className = "tc-btn"
    ): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = className;
      b.textContent = text;
      b.title = title;
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
      parent.appendChild(b);
      return b;
    };

    const addSep = () => {
      const s = document.createElement("span");
      s.className = "tc-cc-sep";
      s.setAttribute("aria-hidden", "true");
      this.el.appendChild(s);
    };

    addBtn(this.el, "Fit All", "Fit all cards in viewport", () => {
      this.hideMenu();
      this.cb.onFitAll();
    });
    addSep();

    addBtn(this.el, "Auto Layout", "Arrange cards with Port-Aware Sugiyama layout", () => {
      this.hideMenu();
      this.cb.onAutoLayout();
    });
    addSep();

    this.nodesWrap = document.createElement("div");
    this.nodesWrap.className = "tc-nodes-wrap";

    this.nodesTrigger = addBtn(
      this.nodesWrap,
      "Nodes (0) ▾",
      "Jump to open card on canvas",
      () => {
        if (this.isOpen) {
          this.hideMenu();
        } else {
          this.showMenu();
        }
      },
      "tc-btn tc-nodes-trigger"
    );
    this.nodesTrigger.setAttribute("aria-haspopup", "listbox");
    this.nodesTrigger.setAttribute("aria-expanded", "false");

    this.nodesMenu = document.createElement("div");
    this.nodesMenu.className = "tc-nodes-menu tc-scrollable";
    this.nodesMenu.setAttribute("role", "listbox");
    this.nodesMenu.style.display = "none";

    this.nodesWrap.appendChild(this.nodesMenu);
    this.el.appendChild(this.nodesWrap);
    addSep();

    addBtn(this.el, "Save", "Save Canvas JSON v2", () => {
      this.hideMenu();
      this.cb.onSaveCanvas();
    });
    addSep();

    addBtn(this.el, "Load", "Load Canvas JSON v2", () => {
      this.hideMenu();
      this.cb.onLoadCanvas();
    });
    addSep();

    addBtn(this.el, "Clear View", "Close all open cards on canvas", () => {
      this.hideMenu();
      this.cb.onClearView();
    });

    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    window.addEventListener("mousedown", (e) => {
      if (this.isOpen && !this.nodesWrap.contains(e.target as Node)) {
        this.hideMenu();
      }
    });
    window.addEventListener("keydown", (e) => {
      if (this.isOpen && e.key === "Escape") {
        this.hideMenu();
      }
    });

    hostEl.appendChild(this.el);
  }

  setOpenNodes(nodes: Array<{ uri: string; title: string }>, selectedUri: string | null): void {
    this.nodes = nodes;
    this.selectedUri = selectedUri;
    this.nodesTrigger.textContent = `Nodes (${nodes.length}) ▾`;
    if (this.isOpen) {
      this.renderMenu();
    }
  }

  private showMenu(): void {
    this.isOpen = true;
    this.renderMenu();
    this.nodesMenu.style.display = "block";
    this.nodesTrigger.classList.add("is-active");
    this.nodesTrigger.setAttribute("aria-expanded", "true");
  }

  private hideMenu(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.nodesMenu.style.display = "none";
    this.nodesTrigger.classList.remove("is-active");
    this.nodesTrigger.setAttribute("aria-expanded", "false");
  }

  private renderMenu(): void {
    this.nodesMenu.innerHTML = "";
    if (this.nodes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tc-nodes-empty";
      empty.textContent = "No open cards";
      this.nodesMenu.appendChild(empty);
      return;
    }

    const sel = this.selectedUri?.toLowerCase() ?? null;
    for (const n of this.nodes) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "tc-nodes-item";
      item.setAttribute("role", "option");
      const isSelected = sel !== null && n.uri.toLowerCase() === sel;
      if (isSelected) {
        item.classList.add("is-selected");
      }
      item.setAttribute("aria-selected", String(isSelected));
      item.textContent = n.title;
      item.title = n.title;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        this.hideMenu();
        this.cb.onJumpNode(n.uri);
      });
      this.nodesMenu.appendChild(item);
    }
  }
}
