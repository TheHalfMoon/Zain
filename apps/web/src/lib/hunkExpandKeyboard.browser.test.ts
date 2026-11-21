import { expect, it, vi } from "vite-plus/test";

import { enhanceHunkExpandKeyboard, scheduleEnhanceHunkExpandKeyboard } from "./hunkExpandKeyboard";

function makeExpandButton(attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("role", "button");
  el.setAttribute("data-expand-button", "");
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

it("adds tabindex, aria-label, and Enter activation to Pierre expand buttons", () => {
  const root = document.createElement("div");
  const up = makeExpandButton({ "data-expand-up": "" });
  const down = makeExpandButton({ "data-expand-down": "" });
  const all = makeExpandButton({ "data-expand-all-button": "" });
  let clicked = 0;
  up.addEventListener("click", () => {
    clicked += 1;
  });
  root.append(up, down, all);

  expect(enhanceHunkExpandKeyboard(root)).toBe(3);
  expect(enhanceHunkExpandKeyboard(root)).toBe(0);

  expect(up.tabIndex).toBe(0);
  expect(up.getAttribute("aria-label")).toBe("Expand unchanged lines above");
  expect(down.getAttribute("aria-label")).toBe("Expand unchanged lines below");
  expect(all.getAttribute("aria-label")).toBe("Expand all unchanged lines");
  expect(up.hasAttribute("data-zain-hunk-expand-kb")).toBe(true);

  up.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(clicked).toBe(1);
  up.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  expect(clicked).toBe(2);
});

it("pierces open shadow roots where Pierre paints expand controls", () => {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  const up = makeExpandButton({ "data-expand-up": "" });
  shadow.append(up);
  const root = document.createElement("div");
  root.append(host);

  expect(enhanceHunkExpandKeyboard(root)).toBe(1);
  expect(up.tabIndex).toBe(0);
  expect(up.hasAttribute("data-zain-hunk-expand-kb")).toBe(true);
  expect(up.getAttribute("aria-label")).toBe("Expand unchanged lines above");
});

it("scheduleEnhanceHunkExpandKeyboard enhances buttons painted after onPostRender", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const host = document.createElement("div");
  root.append(host);
  const shadow = host.attachShadow({ mode: "open" });

  scheduleEnhanceHunkExpandKeyboard(root);
  expect(shadow.querySelector("[data-zain-hunk-expand-kb]")).toBeNull();

  // Pierre paints expand controls into the open shadow root after post-render.
  const up = makeExpandButton({ "data-expand-up": "" });
  shadow.append(up);

  await vi.waitFor(() => {
    expect(up.hasAttribute("data-zain-hunk-expand-kb")).toBe(true);
  });
  expect(up.tabIndex).toBe(0);

  root.remove();
});
