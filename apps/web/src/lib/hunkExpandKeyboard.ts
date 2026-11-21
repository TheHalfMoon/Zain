/**
 * Pierre expand controls lack tabindex/keydown; enhance after post-render.
 * Walk open shadow roots — Pierre CodeView nests `[data-expand-button]` there.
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
