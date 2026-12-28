/** Yield so loading overlays paint before heavy IPC / GPU work. */
export function flushUi(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Animate the real titlebar image from the welcome logo without blocking model loading. */
export function dockPrism(mark: HTMLElement, from: DOMRect): void {
  // A second file can be opened immediately after clearing the library.
  for (const animation of mark.getAnimations()) animation.cancel();
  const to = mark.getBoundingClientRect();
  if (!from.width || !to.width) return;
  const x = from.left - to.left + (from.width - to.width) / 2;
  const y = from.top - to.top + (from.height - to.height) / 2;
  mark.animate([
    { transform: `translate(${x}px, ${y}px) scale(${from.width / to.width})` },
    { transform: "translate(0, 0) scale(1)" },
  ], { duration: 360, easing: "cubic-bezier(.32,.72,0,1)" });
}
