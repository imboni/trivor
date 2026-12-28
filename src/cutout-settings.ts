import { DEFAULT_CUTOUT_USER_OPTIONS, type CutoutUserOptions } from "./cutout-options";
import type { UiBundle } from "./types";

/** Edit a draft so Escape and Cancel leave both the frame and saved settings intact. */
export class CutoutSettings {
  private readonly dialog = document.createElement("dialog");
  private readonly form = document.createElement("form");
  private draft = DEFAULT_CUTOUT_USER_OPTIONS;

  constructor(shell: HTMLElement, apply: (options: CutoutUserOptions, batch: boolean) => void) {
    this.dialog.className = "cutout-settings";
    this.dialog.setAttribute("aria-labelledby", "cutout-settings-title");
    this.form.innerHTML = `
      <header><span class="material-symbols-outlined" aria-hidden="true">tune</span>
        <h2 id="cutout-settings-title" data-copy="cutout_settings"></h2>
        <button type="button" data-action="reset-cutout" data-copy="cutout_reset"></button>
      </header>
      <div class="cutout-presets" role="group">
        <button type="button" data-preset="design"><span class="material-symbols-outlined" aria-hidden="true">design_services</span><span data-copy="cutout_preset_design"></span></button>
        <button type="button" data-preset="presentation"><span class="material-symbols-outlined" aria-hidden="true">slideshow</span><span data-copy="cutout_preset_presentation"></span></button>
        <button type="button" data-preset="original"><span class="material-symbols-outlined" aria-hidden="true">crop_free</span><span data-copy="cutout_preset_original"></span></button>
      </div>
      <section>
        <label><span data-copy="cutout_crop"></span>
          <select name="crop">
            <option value="silhouette" data-copy="cutout_silhouette"></option>
            <option value="viewport" data-copy="cutout_viewport"></option>
          </select>
        </label>
        <label><span data-copy="cutout_padding"></span>
          <input type="range" name="paddingPx" min="0" max="64" step="1">
          <output></output>
        </label>
        <label for="cutout-background"><span data-copy="cutout_background"></span>
          <input type="color" name="color" id="cutout-color">
          <select name="background" id="cutout-background">
            <option value="transparent" data-copy="cutout_transparent"></option>
            <option value="solid" data-copy="cutout_solid"></option>
          </select>
        </label>
      </section>
      <section>
        <label><span data-copy="cutout_auto_fit"></span><input type="checkbox" name="autoFit"></label>
        <label><span data-copy="cutout_shadow"></span><input type="checkbox" name="includeShadow"></label>
        <label><span data-copy="cutout_guides"></span><input type="checkbox" name="includeGuides"></label>
      </section>
      <label><span data-copy="cutout_output"></span>
        <select name="output">
          <option value="preview" data-copy="cutout_output_preview"></option>
          <option value="copy" data-copy="cutout_output_copy"></option>
          <option value="save" data-copy="cutout_output_save"></option>
          <option value="both" data-copy="cutout_output_both"></option>
        </select>
      </label>
      <p class="batch-hint" id="batch-hint" data-copy="cutout_batch_hint"></p>
      <footer>
        <button class="batch-trigger" type="button" value="batch" aria-describedby="batch-hint" data-copy="cutout_batch"></button>
        <button class="btn btn-secondary" type="button" data-action="cancel-cutout" data-copy="stl_export_cancel"></button>
        <button class="btn btn-primary" type="submit" value="apply" data-copy="cutout_apply"></button>
      </footer>`;
    this.dialog.append(this.form);
    shell.append(this.dialog);
    this.form.querySelector("[data-action=cancel-cutout]")!.addEventListener("click", () => this.close());
    this.form.querySelector("[data-action=reset-cutout]")!.addEventListener("click", () => {
      this.fill({ ...DEFAULT_CUTOUT_USER_OPTIONS, maxLongEdge: this.draft.maxLongEdge, superSampling: this.draft.superSampling });
    });
    this.form.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((button) => {
      button.addEventListener("click", () => {
        const preset = button.dataset.preset;
        const original = preset === "original";
        const slide = preset === "presentation";
        this.fill({
          ...this.draft, crop: original || slide ? "viewport" : "silhouette",
          output: this.form.querySelector<HTMLSelectElement>("[name=output]")!.value as CutoutUserOptions["output"],
          paddingPx: 16, autoFit: !original, solid: slide, color: "#ffffff",
          includeGuides: original, includeShadow: slide || original,
        });
      });
    });
    this.form.addEventListener("input", () => this.sync());
    const finish = (batch: boolean) => {
      const control = (key: string) => this.form.elements.namedItem(key) as HTMLInputElement;
      const options = {
        ...this.draft,
        crop: control("crop").value as CutoutUserOptions["crop"],
        paddingPx: control("paddingPx").valueAsNumber,
        color: control("color").value,
        solid: control("background").value === "solid",
        includeShadow: control("includeShadow").checked,
        includeGuides: control("includeGuides").checked,
        autoFit: control("autoFit").checked,
        output: control("output").value as CutoutUserOptions["output"],
      };
      this.close();
      apply(options, batch);
    };
    this.form.querySelector(".batch-trigger")!.addEventListener("click", () => finish(true));
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      finish(false);
    });
  }

  get open(): boolean { return this.dialog.open; }
  close(): void { this.dialog.close(); }

  show(ui: UiBundle, options: CutoutUserOptions): void {
    this.form.querySelectorAll<HTMLElement>("[data-copy]").forEach((el) => {
      el.textContent = ui[el.dataset.copy as keyof UiBundle];
    });
    this.form.querySelector("input[type=color]")!.setAttribute("aria-label", ui.cutout_solid);
    this.form.querySelector(".cutout-presets")!.setAttribute("aria-label", ui.cutout_presets);
    this.fill(options);
    this.dialog.showModal();
  }

  private fill(options: CutoutUserOptions): void {
    this.draft = options;
    for (const [name, value] of Object.entries(options)) {
      const field = this.form.elements.namedItem(name) as HTMLInputElement | null;
      if (!field) continue;
      if (typeof value === "boolean") field.checked = value;
      else field.value = String(value);
    }
    this.form.querySelector<HTMLSelectElement>("[name=background]")!.value = options.solid ? "solid" : "transparent";
    this.sync();
  }

  private sync(): void {
    const padding = this.form.querySelector<HTMLInputElement>("[name=paddingPx]")!;
    padding.disabled = this.form.querySelector<HTMLSelectElement>("[name=crop]")!.value === "viewport";
    this.form.querySelector("output")!.textContent = padding.disabled ? "—" : padding.value + " px";
    this.form.querySelector<HTMLInputElement>("[name=color]")!.hidden =
      this.form.querySelector<HTMLSelectElement>("[name=background]")!.value !== "solid";
  }
}
