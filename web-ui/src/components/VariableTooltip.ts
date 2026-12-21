import type { VariableInspectionDto } from "../types.ts";

export interface VariableTooltipCallbacks {
  inspect: (uri: string, line: number, col: number) => Promise<VariableInspectionDto | null>;
  onJumpToDecl: (uri: string, line1Based: number) => void;
  onOpenType: (uri: string) => void;
  onFindRefs: (uri: string, line0Based: number, col0Based: number, labelHint?: string) => void;
}

export class VariableTooltip {
  private readonly el: HTMLElement;
  private readonly callbacks: VariableTooltipCallbacks;
  private hoverTimer: number | null = null;
  private hideTimer: number | null = null;
  private activeIdentEl: HTMLElement | null = null;
  private isPointerOverTooltip = false;
  private requestSeq = 0;

  constructor(containerEl: HTMLElement, callbacks: VariableTooltipCallbacks) {
    this.callbacks = callbacks;
    this.el = document.createElement("div");
    this.el.className = "tc-var-tooltip";
    this.el.style.display = "none";
    document.body.appendChild(this.el);

    this.el.addEventListener("mouseenter", () => {
      this.isPointerOverTooltip = true;
      this.clearHideTimer();
    });
    this.el.addEventListener("mouseleave", () => {
      this.isPointerOverTooltip = false;
      this.scheduleHide();
    });

    containerEl.addEventListener("mousemove", (e) => {
      const target = e.target as HTMLElement | null;
      const ident = target?.closest(".tc-code-body [data-ident='1']") as HTMLElement | null;
      if (!ident) {
        if (this.activeIdentEl) {
          this.activeIdentEl = null;
          this.clearHoverTimer();
          this.scheduleHide();
        }
        return;
      }

      if (ident === this.activeIdentEl) {
        this.clearHideTimer();
        return;
      }

      this.activeIdentEl = ident;
      this.clearHoverTimer();
      this.clearHideTimer();

      const card = ident.closest(".tc-card") as HTMLElement | null;
      const uri = card?.dataset.uri;
      if (!uri) return;
      const line = Number(ident.dataset.line ?? 0);
      const col = Number(ident.dataset.col ?? 0);

      this.hoverTimer = window.setTimeout(async () => {
        const seq = ++this.requestSeq;
        let info: VariableInspectionDto | null = null;
        try {
          info = await this.callbacks.inspect(uri, line, col);
        } catch {
          if (seq === this.requestSeq) {
            this.hide();
          }
          return;
        }
        if (seq !== this.requestSeq || !this.activeIdentEl || !ident.isConnected) return;
        if (!info) {
          this.hide();
          return;
        }
        this.show(info, ident, uri, line, col);
      }, 250);
    });

    containerEl.addEventListener("mouseleave", () => {
      this.activeIdentEl = null;
      this.clearHoverTimer();
      this.scheduleHide();
    });
  }

  hide(): void {
    this.requestSeq++;
    this.activeIdentEl = null;
    this.clearHoverTimer();
    this.clearHideTimer();
    this.el.style.display = "none";
  }

  private show(
    info: VariableInspectionDto,
    anchorEl: HTMLElement,
    sourceUri: string,
    line0: number,
    col0: number
  ): void {
    this.el.replaceChildren();

    const sig = document.createElement("div");
    sig.className = "tc-tip-sig";
    const nameSpan = document.createElement("span");
    nameSpan.className = "tc-tip-name";
    nameSpan.textContent = info.name;
    const typeSpan = document.createElement("span");
    typeSpan.className = "tc-tip-type";
    typeSpan.textContent = info.typeName;
    sig.appendChild(nameSpan);
    sig.appendChild(document.createTextNode(" : "));
    sig.appendChild(typeSpan);
    if (info.initialValue) {
      const initSpan = document.createElement("span");
      initSpan.className = "tc-tip-init";
      initSpan.textContent = ` := ${info.initialValue}`;
      sig.appendChild(initSpan);
    }
    this.el.appendChild(sig);

    const meta = document.createElement("div");
    meta.className = "tc-tip-meta";
    const scopeLine = document.createElement("div");
    const scopeKey = document.createElement("span");
    scopeKey.className = "tc-tip-k";
    scopeKey.textContent = "Scope:";
    scopeLine.appendChild(scopeKey);
    scopeLine.appendChild(document.createTextNode(` ${info.scope}`));

    const declLine = document.createElement("div");
    const declKey = document.createElement("span");
    declKey.className = "tc-tip-k";
    declKey.textContent = "Declared:";
    declLine.appendChild(declKey);
    declLine.appendChild(document.createTextNode(` ${info.declaredIn.qualifiedName} (line ${info.declaredIn.line})`));

    meta.appendChild(scopeLine);
    meta.appendChild(declLine);
    this.el.appendChild(meta);

    if (info.docComment) {
      const doc = document.createElement("div");
      doc.className = "tc-tip-doc";
      doc.textContent = info.docComment;
      this.el.appendChild(doc);
    }

    const actions = document.createElement("div");
    actions.className = "tc-tip-actions";

    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.textContent = "Open Definition";
    jumpBtn.addEventListener("click", () => {
      this.hide();
      this.callbacks.onJumpToDecl(info.declaredIn.uri, info.declaredIn.line);
    });
    actions.appendChild(jumpBtn);

    if (info.isNavigable && info.typeTargetUri) {
      const targetUri = info.typeTargetUri;
      const typeBtn = document.createElement("button");
      typeBtn.type = "button";
      typeBtn.textContent = "Open Type";
      typeBtn.addEventListener("click", () => {
        this.hide();
        this.callbacks.onOpenType(targetUri);
      });
      actions.appendChild(typeBtn);
    }

    const refsBtn = document.createElement("button");
    refsBtn.type = "button";
    refsBtn.textContent = "Find Refs";
    refsBtn.addEventListener("click", () => {
      this.hide();
      this.callbacks.onFindRefs(sourceUri, line0, col0, info.name);
    });
    actions.appendChild(refsBtn);

    this.el.appendChild(actions);
    this.el.style.display = "block";

    const rect = anchorEl.getBoundingClientRect();
    const tipRect = this.el.getBoundingClientRect();
    const bottomLimit = window.innerHeight - 28;
    const left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, rect.left));
    const preferredTop =
      rect.bottom + 8 + tipRect.height > bottomLimit
        ? rect.top - tipRect.height - 8
        : rect.bottom + 8;
    const top = Math.max(8, Math.min(bottomLimit - tipRect.height, preferredTop));

    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer !== null) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
  }

  private scheduleHide(): void {
    this.clearHideTimer();
    this.hideTimer = window.setTimeout(() => {
      if (!this.isPointerOverTooltip && !this.activeIdentEl) {
        this.el.style.display = "none";
      }
    }, 120);
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
