import type { UiBundle } from "./types";

/** The confirmation explains geometry-only output before a save panel opens. */
export class MeshExportDialog {
  readonly element = document.createElement("dialog");
  private readonly scale: HTMLSelectElement;
  private ui!: UiBundle;
  private confirm: ((scale: number | null) => void) | null = null;
  private previousFocus: HTMLElement | null = null;

  constructor(shell: HTMLElement) {
    this.element.className = "stl-export-dialog";
    this.element.dataset.bind = "stl-export-dialog";
    this.element.setAttribute("aria-labelledby", "stl-export-title");
    this.element.setAttribute("aria-describedby", "stl-export-notice");
    this.element.innerHTML = `
      <h2 id="stl-export-title" data-stl-copy="stl_export_title"></h2>
      <p id="stl-export-notice" data-stl-copy="stl_export_notice"></p>
      <label for="stl-export-scale" data-stl-copy="stl_export_scale"></label>
      <select id="stl-export-scale" data-bind="stl-scale">
        <option value="1" data-stl-copy="stl_export_scale_original"></option>
        <option value="1000" data-stl-copy="stl_export_scale_mm"></option>
      </select>
      <p class="stl-export-hint" data-stl-copy="stl_export_units_hint"></p>
      <div class="stl-export-actions">
        <button type="button" data-action="stl-export-cancel" data-stl-copy="stl_export_cancel" autofocus></button>
        <button type="button" class="stl-export-primary" data-action="stl-export-confirm" data-stl-copy="stl_export_confirm"></button>
      </div>`;
    this.scale = this.element.querySelector("select")!;
    this.element.querySelector('[data-action="stl-export-cancel"]')!.addEventListener("click", () => this.close());
    this.element.querySelector('[data-action="stl-export-confirm"]')!.addEventListener("click", () => {
      const scale = Number(this.scale.value);
      const confirm = this.confirm;
      if (!confirm || (scale !== 1 && scale !== 1000)) return;
      this.close(scale);
    });
    this.element.addEventListener("cancel", (event) => { event.preventDefault(); this.close(); });
    this.element.addEventListener("click", (event) => {
      if (event.target !== this.element) return;
      const rect = this.element.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) this.close();
    });
    shell.appendChild(this.element);
  }

  get open(): boolean { return this.element.open; }

  setUi(ui: UiBundle): void {
    this.ui = ui;
    this.element.querySelectorAll<HTMLElement>("[data-stl-copy]").forEach((node) => {
      node.textContent = ui[node.dataset.stlCopy as keyof UiBundle];
    });
  }

  show(format: "obj" | "stl", confirm: (scale: number | null) => void): void {
    if (this.open) return;
    this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.element.querySelector<HTMLElement>("h2")!.dataset.stlCopy = format + "_export_title";
    this.element.querySelector<HTMLElement>("p")!.dataset.stlCopy = format + "_export_notice";
    this.element.querySelectorAll<HTMLElement>("label, select, .stl-export-hint").forEach((el) => {
      el.hidden = format === "obj";
    });
    this.setUi(this.ui);
    this.confirm = confirm;
    this.scale.value = "1";
    this.element.showModal();
  }

  close(scale: number | null = null): void {
    if (!this.open) return;
    const done = this.confirm;
    this.confirm = null;
    this.element.close();
    if (this.previousFocus?.isConnected) this.previousFocus.focus({ preventScroll: true });
    this.previousFocus = null;
    done?.(scale);
  }
}
