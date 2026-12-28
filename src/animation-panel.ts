import type { ModelAnimationState, ModelAnimationController } from "./model-animation";
import type { UiBundle } from "./types";

function timeLabel(seconds: number): string {
  const tenths = Math.floor(Math.max(0, seconds) * 10);
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, "0")}.${tenths % 10}`;
}

/** Small transport for the currently rendered asset; never inject asset names as HTML. */
export class AnimationPanel {
  readonly element = document.createElement("section");
  private readonly title: HTMLElement;
  private readonly clip: HTMLSelectElement;
  private readonly toggle: HTMLButtonElement;
  private readonly icon: HTMLElement;
  private readonly timeline: HTMLInputElement;
  private readonly time: HTMLElement;
  private readonly speed: HTMLSelectElement;
  private ui?: UiBundle;
  private ready = false;
  private previous?: ModelAnimationState;

  constructor(
    private readonly shell: HTMLElement,
    private readonly controller: ModelAnimationController,
    private readonly onVisibilityChange: () => void,
    private readonly onError: () => void,
  ) {
    this.element.className = "animation-panel glass-capsule";
    this.element.hidden = true;
    this.element.innerHTML = `
      <div class="animation-heading">
        <span class="animation-title"></span>
        <select data-animation="clip"></select>
        <select data-animation="speed">
          <option value="0.25">0.25×</option><option value="0.5">0.5×</option>
          <option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option>
        </select>
      </div>
      <div class="animation-transport">
        <button type="button" class="dock-btn" data-animation="toggle"><span class="material-symbols-outlined" aria-hidden="true">play_arrow</span></button>
        <input type="range" data-animation="timeline" min="0" max="0" step="0.01" value="0" />
        <span class="animation-time"></span>
      </div>`;
    const pick = <T extends Element>(selector: string) => this.element.querySelector(selector) as T;
    this.title = pick(".animation-title");
    this.clip = pick('[data-animation="clip"]');
    this.toggle = pick('[data-animation="toggle"]');
    this.icon = pick(".material-symbols-outlined");
    this.timeline = pick('[data-animation="timeline"]');
    this.time = pick(".animation-time");
    this.speed = pick('[data-animation="speed"]');
    this.clip.addEventListener("change", () => {
      void controller.select(this.clip.value).catch(() => this.onError());
    });
    this.toggle.addEventListener("click", () => controller.toggle());
    this.timeline.addEventListener("input", () => {
      const seconds = this.timeline.valueAsNumber;
      // The native range only reaches multiples of its 0.01s step. Map the
      // last tick back to the exact duration, including sub-centisecond clips.
      controller.seek(seconds === Number(this.timeline.max) ? this.previous?.duration ?? seconds : seconds);
    });
    this.speed.addEventListener("change", () => controller.setSpeed(Number(this.speed.value)));
    // Native range/select keyboard and wheel interactions belong to the transport.
    this.element.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.stopPropagation();
      }
    });
    this.element.addEventListener("wheel", (event) => event.stopPropagation());
    shell.appendChild(this.element);
    controller.subscribe((state) => this.render(state));
  }

  setUi(ui: UiBundle): void {
    this.ui = ui;
    this.title.textContent = ui.animation_title;
    this.element.setAttribute("aria-label", ui.animation_title);
    for (const [control, label] of [
      [this.clip, ui.animation_clip], [this.speed, ui.animation_speed],
      [this.timeline, ui.animation_timeline],
    ] as const) {
      control.setAttribute("aria-label", label);
      control.title = label;
    }
    this.render(this.controller.state);
  }

  setReady(ready: boolean): void {
    if (this.ready === ready) return;
    this.ready = ready;
    this.render(this.controller.state);
  }

  private render(state: ModelAnimationState): void {
    const visible = this.ready && !!this.ui && state.names.length > 0;
    if (this.element.hidden === visible) {
      this.element.hidden = !visible;
      this.shell.classList.toggle("has-animation", visible);
      this.onVisibilityChange();
    }
    const previous = this.previous;
    this.previous = state;
    const clipsChanged = !previous || state.names.length !== previous.names.length ||
      state.names.some((name, i) => name !== previous.names[i]);
    if (clipsChanged) {
      const options = document.createDocumentFragment();
      for (const name of state.names) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        options.appendChild(option);
      }
      this.clip.replaceChildren(options);
    }
    if (clipsChanged || state.name !== previous?.name) this.clip.value = state.name ?? "";
    if (clipsChanged || state.locked !== previous?.locked || state.duration !== previous?.duration) {
      this.clip.disabled = state.locked || state.names.length < 2;
      this.toggle.disabled = this.timeline.disabled = state.locked || state.duration <= 0;
      this.speed.disabled = state.locked;
    }
    if (state.speed !== previous?.speed) this.speed.value = String(state.speed);
    const label = (state.paused ? this.ui?.animation_play : this.ui?.animation_pause) ?? "";
    if (this.toggle.title !== label) {
      this.toggle.setAttribute("aria-label", label);
      this.toggle.title = label;
    }
    if (state.paused !== previous?.paused) this.icon.textContent = state.paused ? "play_arrow" : "pause";
    if (state.duration !== previous?.duration) {
      this.timeline.max = String(state.duration > 0 ? Math.max(1, Math.round(state.duration * 100)) / 100 : 0);
    }
    if (state.duration !== previous?.duration || state.currentTime !== previous?.currentTime) {
      this.timeline.value = state.currentTime === state.duration ? this.timeline.max : String(state.currentTime);
    }
    if (state.duration !== previous?.duration || Math.floor(state.currentTime * 10) !== Math.floor(previous.currentTime * 10)) {
      const text = `${timeLabel(state.currentTime)} / ${timeLabel(state.duration)}`;
      this.timeline.setAttribute("aria-valuetext", text);
      this.time.textContent = text;
    }
  }
}
