/**
 * Pierre `@pierre/diffs` paints hunk context expand controls as
 * `div[role=button][data-expand-button]` without tabindex or a key handler.
 * InteractionManager only listens for pointer click. This helper makes those
 * controls keyboard-reachable after each post-render without patching Pierre.
 */

const ENHANCED_ATTR = "data-zain-hunk-expand-kb";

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

/** Mark Pierre hunk expand controls focusable and activatable via Enter/Space. */
export function enhanceHunkExpandKeyboard(root: ParentNode): number {
  let enhanced = 0;
  for (const el of root.querySelectorAll<HTMLElement>("[data-expand-button]")) {
    if (el.hasAttribute(ENHANCED_ATTR)) continue;
    el.setAttribute(ENHANCED_ATTR, "");
    if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
    if (!el.getAttribute("aria-label")) el.setAttribute("aria-label", expandLabel(el));
    el.addEventListener("keydown", onExpandKeyDown);
    enhanced += 1;
  }
  return enhanced;
}
