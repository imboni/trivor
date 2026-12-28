/** Public model-viewer animation API; no private mixer/scene access is needed. */
export interface AnimationTarget extends EventTarget {
  src: string | null;
  readonly availableAnimations: string[];
  animationName: string | undefined;
  animationCrossfadeDuration: number;
  readonly duration: number;
  readonly paused: boolean;
  currentTime: number;
  timeScale: number;
  updateComplete: Promise<unknown>;
  play(options?: { repetitions?: number; pingpong?: boolean }): void;
  pause(): void;
}

export interface ModelAnimationState {
  names: string[];
  name: string | null;
  duration: number;
  currentTime: number;
  paused: boolean;
  speed: number;
  locked: boolean;
}

export const ANIMATION_SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const;
const emptyState = (): ModelAnimationState => ({
  names: [], name: null, duration: 0, currentTime: 0, paused: true, speed: 1, locked: false,
});
const positive = (value: number): number => Number.isFinite(value) && value > 0 ? value : 0;
const clampTime = (value: number, duration: number): number => Math.max(0, Math.min(value, duration));

/** Owns one loaded model's animation state, including capture and replacement. */
export class ModelAnimationController {
  private target: AnimationTarget | null = null;
  private value = emptyState();
  private generation = 0;
  private frame: number | null = null;
  private listeners = new Set<(state: ModelAnimationState) => void>();
  private pending: Promise<void> = Promise.resolve();
  private changingTime = false;
  private readonly onPlayback = () => {
    if (this.changingTime) return;
    this.refresh();
    this.schedule();
  };

  get state(): ModelAnimationState {
    this.readTarget();
    return { ...this.value, names: [...this.value.names] };
  }

  subscribe(listener: (state: ModelAnimationState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  unbind(): void {
    this.generation++;
    this.pending = Promise.resolve();
    this.stopFrame();
    const previous = this.target;
    this.target = null;
    if (previous) {
      for (const event of ["play", "pause", "finished"]) previous.removeEventListener(event, this.onPlayback);
      previous.pause?.();
    }
    this.value = emptyState();
    this.emit();
  }

  async bind(target: AnimationTarget, restore?: ModelAnimationState): Promise<void> {
    this.unbind();
    this.target = target;
    const names = Array.isArray(target.availableAnimations)
      ? [...new Set(target.availableAnimations.filter((name) => typeof name === "string"))] : [];
    this.value.names = names;
    if (!names.length) { this.emit(); return; }
    for (const event of ["play", "pause", "finished"]) target.addEventListener(event, this.onPlayback);
    const sameClip = restore?.name != null && names.includes(restore.name);
    const fraction = restore && positive(restore.duration) ? clampTime(restore.currentTime, restore.duration) / restore.duration : 0;
    this.value.speed = restore && ANIMATION_SPEEDS.includes(restore.speed as typeof ANIMATION_SPEEDS[number]) ? restore.speed : 1;
    await this.choose(sameClip ? restore!.name! : names[0], sameClip ? fraction : 0, !!sameClip && !restore!.paused);
  }

  /** Transfer an already selected, loaded element without an asynchronous gap. */
  adoptPrepared(target: AnimationTarget, prepared: ModelAnimationState): void {
    this.unbind();
    this.target = target;
    this.value = { ...prepared, names: [...prepared.names], locked: false };
    if (prepared.name !== null) {
      for (const event of ["play", "pause", "finished"]) target.addEventListener(event, this.onPlayback);
      this.value.locked = true;
      target.timeScale = prepared.speed;
      this.writeTime(target, clampTime(prepared.currentTime, positive(target.duration)));
      this.value.locked = false;
      if (!prepared.paused && positive(target.duration)) target.play();
    }
    this.refresh();
    this.schedule();
  }

  select(name: string): Promise<void> {
    if (!this.target || this.value.locked || !this.value.names.includes(name) || name === this.value.name) return Promise.resolve();
    return this.choose(name, 0, !this.target.paused);
  }

  toggle(): void {
    const target = this.target;
    if (!target || this.value.locked || this.value.name === null || !positive(target.duration)) return;
    if (target.paused) target.play();
    else target.pause();
    this.refresh();
    this.schedule();
  }

  seek(seconds: number): void {
    const target = this.target;
    if (!target || this.value.locked || this.value.name === null || !Number.isFinite(seconds)) return;
    target.pause();
    this.writeTime(target, clampTime(seconds, positive(target.duration)));
    this.refresh();
    this.schedule();
  }

  setSpeed(speed: number): void {
    if (!this.target || this.value.locked || !ANIMATION_SPEEDS.includes(speed as typeof ANIMATION_SPEEDS[number])) return;
    this.target.timeScale = speed;
    this.value.speed = speed;
    this.refresh();
  }

  /** Snapshot only after clip selection has applied its duration and playback state. */
  async settledState(): Promise<ModelAnimationState> {
    for (;;) {
      const pending = this.pending;
      await pending;
      // A listener or another operation may have started a newer selection.
      if (pending === this.pending) return this.state;
    }
  }

  /** Freeze both measurement and all export tiles at the same pose. */
  async withFrozen<T>(operation: () => Promise<T>): Promise<T> {
    await this.settledState();
    const target = this.target;
    if (!target || this.value.name === null) return operation();
    const generation = this.generation;
    const source = target.src;
    const before = this.state;
    this.value.locked = true;
    target.pause();
    this.refresh();
    this.stopFrame();
    try {
      return await operation();
    } finally {
      if (this.target === target && this.generation === generation && target.src === source) {
        this.writeTime(target, before.currentTime);
        target.timeScale = before.speed;
        this.value.locked = false;
        if (!before.paused) target.play();
        this.refresh();
        this.schedule();
      }
    }
  }

  dispose(): void {
    this.unbind();
    this.listeners.clear();
  }

  private choose(name: string, fraction: number, playing: boolean): Promise<void> {
    const target = this.target!;
    const generation = this.generation;
    this.value.name = name;
    this.value.locked = true;
    target.pause();
    this.stopFrame();
    target.animationCrossfadeDuration = 0;
    target.animationName = name;
    this.emit();
    const current = () => target === this.target && generation === this.generation;
    const selection = (async () => {
      try {
        // Lit applies animationName in updated(); duration before this belongs to the old clip.
        await target.updateComplete;
        if (!current()) return;
        target.timeScale = this.value.speed;
        this.writeTime(target, fraction * positive(target.duration));
        this.value.locked = false;
        if (playing && positive(target.duration)) target.play();
        this.refresh();
        this.schedule();
      } catch (error) {
        // A replaced model may reject its last Lit update after disposal. Its
        // failure no longer belongs to the visible model or its controls.
        if (!current()) return;
        this.value.locked = false;
        target.pause();
        this.refresh();
        throw error;
      }
    })();
    this.pending = selection.catch(() => {});
    return selection;
  }

  private writeTime(target: AnimationTarget, seconds: number): void {
    // model-viewer's currentTime uses AnimationMixer.setTime(), which multiplies
    // by mixer.timeScale. Neutralize speed so scrubbing always means seconds.
    const speed = target.timeScale;
    this.changingTime = true;
    try {
      // LoopOnce allows an exact seek to the final pose instead of wrapping to zero.
      target.play({ repetitions: 1 });
      target.pause();
      target.timeScale = 1;
      target.currentTime = seconds;
    } finally {
      target.timeScale = speed;
      this.changingTime = false;
    }
  }

  private readTarget(): void {
    if (!this.target || this.value.name === null) return;
    this.value.duration = positive(this.target.duration);
    this.value.currentTime = clampTime(positive(this.target.currentTime), this.value.duration);
    this.value.paused = this.target.paused;
  }

  private emit(): void {
    const state = this.state;
    for (const listener of this.listeners) listener({ ...state, names: [...state.names] });
  }

  private refresh(): void { this.emit(); }

  private stopFrame(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private schedule(): void {
    if (!this.target || this.target.paused || this.value.locked || this.value.name === null || !positive(this.target.duration)) {
      this.stopFrame();
      return;
    }
    if (this.frame !== null) return;
    const generation = this.generation;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (generation !== this.generation) return;
      this.refresh();
      this.schedule();
    });
  }
}
