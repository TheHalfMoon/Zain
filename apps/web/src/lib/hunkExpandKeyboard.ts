/**
 * Pierre expand controls lack tabindex/keydown; enhance after post-render.
 * Walk open shadow roots — Pierre CodeView nests `[data-expand-button]` there.
 *
 * Timing: onPostRender can fire before Pierre paints expand buttons into shadow
 * DOM. scheduleEnhanceHunkExpandKeyboard retries via rAF + MutationObserver.
 */

const ENHANCED_ATTR = "data-zain-hunk-expand-kb";

/** Bounded post-render settle window (~1s at 60fps). */
const SETTLE_FRAMES = 60;

const pendingRaf = new WeakMap<ParentNode, number>();
const pendingObservers = new WeakMap<ParentNode, MutationObserver>();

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
    if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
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

function stopSchedule(root: ParentNode): void {
  const raf = pendingRaf.get(root);
  if (raf !== undefined) {
    cancelAnimationFrame(raf);
    pendingRaf.delete(root);
  }
  const observer = pendingObservers.get(root);
  if (observer) {
    observer.disconnect();
    pendingObservers.delete(root);
  }
}

/**
 * Enhance immediately, then keep retrying until Pierre settles expand buttons
 * into (shadow) DOM. Idempotent; replaces any prior schedule for the same root.
 */
export function scheduleEnhanceHunkExpandKeyboard(root: ParentNode): void {
  stopSchedule(root);
  enhanceHunkExpandKeyboard(root);

  const observer = new MutationObserver(() => {
    enhanceHunkExpandKeyboard(root);
    observeShadowRoots(observer, root);
  });
  observer.observe(root, { childList: true, subtree: true });
  observeShadowRoots(observer, root);
  pendingObservers.set(root, observer);

  let framesLeft = SETTLE_FRAMES;
  const tick = () => {
    enhanceHunkExpandKeyboard(root);
    observeShadowRoots(observer, root);
    framesLeft -= 1;
    if (framesLeft <= 0) {
      stopSchedule(root);
      return;
    }
    pendingRaf.set(root, requestAnimationFrame(tick));
  };
  pendingRaf.set(root, requestAnimationFrame(tick));
}
