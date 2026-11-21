/**
 * Make Pierre `[data-expand-button]` controls keyboard-focusable (shadow-piercing).
 * `scheduleEnhanceHunkExpandKeyboard` keeps observing while the root stays connected
 * (rAF settle + MutationObserver + interval; hard-capped) because onPostRender often races paint.
 */

const ENHANCED_ATTR = "data-zain-hunk-expand-kb";

/** Fast rAF settle window (~1s at 60fps) before falling back to observer-only. */
const SETTLE_FRAMES = 60;

/** Hard cap so a leaked schedule cannot observe forever if disconnect is missed. */
const OBSERVE_MAX_MS = 20_000;

const pendingRaf = new WeakMap<ParentNode, number>();
const pendingObservers = new WeakMap<ParentNode, MutationObserver>();
const pendingIntervals = new WeakMap<ParentNode, number>();
const pendingTimeouts = new WeakMap<ParentNode, number>();

function expandLabel(el: HTMLElement): string {
  if (el.hasAttribute("data-expand-all-button")) return "Expand all unchanged lines";
  if (el.hasAttribute("data-expand-up")) return "Expand unchanged lines above";
  if (el.hasAttribute("data-expand-down")) return "Expand unchanged lines below";
  return "Expand unchanged lines";
}

function onExpandKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  (event.currentTarget as HTMLElement).click();
}

function collectExpandButtons(root: ParentNode | ShadowRoot): HTMLElement[] {
  const found = Array.from(root.querySelectorAll<HTMLElement>("[data-expand-button]"));
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
    if (el.shadowRoot) found.push(...collectExpandButtons(el.shadowRoot));
  }
  return found;
}

/** Mark Pierre hunk expand controls focusable and activatable via Enter/Space. */
export function enhanceHunkExpandKeyboard(root: ParentNode): number {
  let enhanced = 0;
  for (const el of collectExpandButtons(root)) {
    if (el.hasAttribute(ENHANCED_ATTR)) continue;
    el.setAttribute(ENHANCED_ATTR, "");
    // Pierre may stamp tabindex="-1"; force keyboard focusability.
    el.tabIndex = 0;
    if (!el.getAttribute("aria-label")) el.setAttribute("aria-label", expandLabel(el));
    el.addEventListener("keydown", onExpandKeyDown);
    enhanced += 1;
  }
  return enhanced;
}

function observeShadowRoots(observer: MutationObserver, root: ParentNode | ShadowRoot): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
    if (!el.shadowRoot) continue;
    observer.observe(el.shadowRoot, { childList: true, subtree: true });
    observeShadowRoots(observer, el.shadowRoot);
  }
}

function isConnectedRoot(root: ParentNode): boolean {
  return root instanceof Node ? root.isConnected : true;
}

function stopSchedule(root: ParentNode): void {
  const raf = pendingRaf.get(root);
  if (raf !== undefined) {
    cancelAnimationFrame(raf);
    pendingRaf.delete(root);
  }
  const interval = pendingIntervals.get(root);
  if (interval !== undefined) {
    clearInterval(interval);
    pendingIntervals.delete(root);
  }
  const timeout = pendingTimeouts.get(root);
  if (timeout !== undefined) {
    clearTimeout(timeout);
    pendingTimeouts.delete(root);
  }
  const observer = pendingObservers.get(root);
  if (observer) {
    observer.disconnect();
    pendingObservers.delete(root);
  }
}

/**
 * Enhance immediately, then keep retrying until Pierre settles expand buttons.
 * Idempotent; replaces any prior schedule for the same root. Observer stays alive
 * while `root` is connected (up to OBSERVE_MAX_MS) past the short rAF settle window.
 */
export function scheduleEnhanceHunkExpandKeyboard(root: ParentNode): void {
  stopSchedule(root);
  enhanceHunkExpandKeyboard(root);

  const run = () => {
    if (!isConnectedRoot(root)) {
      stopSchedule(root);
      return;
    }
    enhanceHunkExpandKeyboard(root);
    const observer = pendingObservers.get(root);
    if (observer) observeShadowRoots(observer, root);
  };

  const observer = new MutationObserver(run);
  observer.observe(root, { childList: true, subtree: true });
  observeShadowRoots(observer, root);
  pendingObservers.set(root, observer);

  let framesLeft = SETTLE_FRAMES;
  const tick = () => {
    run();
    framesLeft -= 1;
    if (framesLeft <= 0) {
      pendingRaf.delete(root);
      return;
    }
    pendingRaf.set(root, requestAnimationFrame(tick));
  };
  pendingRaf.set(root, requestAnimationFrame(tick));

  pendingIntervals.set(root, window.setInterval(run, 250) as unknown as number);
  pendingTimeouts.set(
    root,
    window.setTimeout(() => stopSchedule(root), OBSERVE_MAX_MS) as unknown as number,
  );
}
