/**
 * Z-17 design language v1 — proposed token source (Increment 1).
 * Declared light/dark foreground↔background pairings are what
 * `contrast-check.ts` validates. Increment 2 wires these into apps/web theme roles.
 */

export type ThemeMode = "light" | "dark";

export type ContrastLevel = "normal" | "ui";

/** WCAG 2.2 AA floors used by the checker. */
export const WCAG_AA = {
  normal: 4.5,
  ui: 3.0,
} as const;

export type ColorTokenMap = Readonly<{
  canvas: string;
  surface: string;
  surfaceRaised: string;
  text: string;
  textMuted: string;
  border: string;
  brand: string;
  brandForeground: string;
  attention: string;
  attentionForeground: string;
  focus: string;
  success: string;
  successForeground: string;
  successSurface: string;
  warning: string;
  warningForeground: string;
  warningSurface: string;
  danger: string;
  dangerForeground: string;
  dangerSurface: string;
  info: string;
  infoForeground: string;
  infoSurface: string;
  unknown: string;
  unknownForeground: string;
  unknownSurface: string;
}>;

/**
 * Cool-gray 12-step scale (light → dark). Hue sits near teal-green so it
 * belongs with Zain Jade; deliberately not warm cream and not purple-tinted.
 */
export const ZAIN_NEUTRAL_SCALE = [
  "#F7F9F8",
  "#F4F7F6",
  "#E8EEEC",
  "#D5DED9",
  "#B8C4BF",
  "#7A8B85",
  "#5A6B65",
  "#3F4D48",
  "#2A3531",
  "#1A2421",
  "#0F1614",
  "#0B1210",
] as const;

/** Zain Jade (brand) + warm amber (attention only). Brand is never status. */
export const ZAIN_BRAND = {
  jade: {
    light: "#0D6B5C",
    dark: "#3FA894",
  },
  amber: {
    light: "#9A5B00",
    dark: "#E0A84A",
  },
} as const;

export const ZAIN_COLORS: Readonly<Record<ThemeMode, ColorTokenMap>> = {
  light: {
    canvas: "#F4F7F6",
    surface: "#FFFFFF",
    surfaceRaised: "#F7F9F8",
    text: "#1A2421",
    textMuted: "#55635E",
    border: "#7A8B85",
    brand: "#0D6B5C",
    brandForeground: "#FFFFFF",
    attention: "#9A5B00",
    attentionForeground: "#FFFFFF",
    focus: "#0D6B5C",
    success: "#1F7A4D",
    successForeground: "#145C3A",
    successSurface: "#E6F3EC",
    warning: "#9A5B00",
    warningForeground: "#7A4800",
    warningSurface: "#F7EEDF",
    danger: "#C0392B",
    dangerForeground: "#8B1E1E",
    dangerSurface: "#F8EAEA",
    info: "#2B6A8A",
    infoForeground: "#1A4F6B",
    infoSurface: "#E7F1F6",
    // Distinct violet-gray so "unknown outcome" never reads as success/danger.
    unknown: "#6B6570",
    unknownForeground: "#4A4552",
    unknownSurface: "#EEEBF0",
  },
  dark: {
    canvas: "#0B1210",
    surface: "#121A17",
    surfaceRaised: "#1A2421",
    text: "#E6EEEC",
    textMuted: "#9AABA4",
    border: "#5A6B65",
    brand: "#3FA894",
    brandForeground: "#06241F",
    attention: "#E0A84A",
    attentionForeground: "#1A1205",
    focus: "#3FA894",
    success: "#3DB87A",
    successForeground: "#B8E8CF",
    successSurface: "#143528",
    warning: "#E0A84A",
    warningForeground: "#F5D9A0",
    warningSurface: "#2A2110",
    danger: "#E06A5C",
    dangerForeground: "#F5C4BE",
    dangerSurface: "#2A1412",
    info: "#6AA8C8",
    infoForeground: "#C5DCE8",
    infoSurface: "#122430",
    unknown: "#A39AAD",
    unknownForeground: "#DDD7E4",
    unknownSurface: "#221F28",
  },
};

export type DeclaredPairing = Readonly<{
  id: string;
  theme: ThemeMode;
  foreground: keyof ColorTokenMap;
  background: keyof ColorTokenMap;
  level: ContrastLevel;
  note?: string;
}>;

/**
 * Only these pairings are asserted (per Z-17 / GATE-A11Y-01 declared-pairings rule).
 * Do not invent cross-products of every token against every surface.
 */
export const DECLARED_PAIRINGS: ReadonlyArray<DeclaredPairing> = [
  // Light — text and brand
  {
    id: "light/text-on-canvas",
    theme: "light",
    foreground: "text",
    background: "canvas",
    level: "normal",
  },
  {
    id: "light/text-on-surface",
    theme: "light",
    foreground: "text",
    background: "surface",
    level: "normal",
  },
  {
    id: "light/muted-on-canvas",
    theme: "light",
    foreground: "textMuted",
    background: "canvas",
    level: "normal",
  },
  {
    id: "light/brand-fg-on-brand",
    theme: "light",
    foreground: "brandForeground",
    background: "brand",
    level: "normal",
  },
  {
    id: "light/brand-on-canvas",
    theme: "light",
    foreground: "brand",
    background: "canvas",
    level: "normal",
    note: "Brand as text/link on canvas",
  },
  {
    id: "light/attention-fg-on-attention",
    theme: "light",
    foreground: "attentionForeground",
    background: "attention",
    level: "normal",
  },
  {
    id: "light/attention-on-canvas",
    theme: "light",
    foreground: "attention",
    background: "canvas",
    level: "normal",
  },
  {
    id: "light/focus-on-canvas",
    theme: "light",
    foreground: "focus",
    background: "canvas",
    level: "ui",
    note: "Focus ring / UI component ≥ 3:1",
  },
  {
    id: "light/border-on-canvas",
    theme: "light",
    foreground: "border",
    background: "canvas",
    level: "ui",
  },
  // Light — status
  {
    id: "light/success-fg-on-surface",
    theme: "light",
    foreground: "successForeground",
    background: "successSurface",
    level: "normal",
  },
  {
    id: "light/warning-fg-on-surface",
    theme: "light",
    foreground: "warningForeground",
    background: "warningSurface",
    level: "normal",
  },
  {
    id: "light/danger-fg-on-surface",
    theme: "light",
    foreground: "dangerForeground",
    background: "dangerSurface",
    level: "normal",
  },
  {
    id: "light/info-fg-on-surface",
    theme: "light",
    foreground: "infoForeground",
    background: "infoSurface",
    level: "normal",
  },
  {
    id: "light/unknown-fg-on-surface",
    theme: "light",
    foreground: "unknownForeground",
    background: "unknownSurface",
    level: "normal",
  },
  // Dark — text and brand
  {
    id: "dark/text-on-canvas",
    theme: "dark",
    foreground: "text",
    background: "canvas",
    level: "normal",
  },
  {
    id: "dark/text-on-surface",
    theme: "dark",
    foreground: "text",
    background: "surface",
    level: "normal",
  },
  {
    id: "dark/muted-on-canvas",
    theme: "dark",
    foreground: "textMuted",
    background: "canvas",
    level: "normal",
  },
  {
    id: "dark/brand-fg-on-brand",
    theme: "dark",
    foreground: "brandForeground",
    background: "brand",
    level: "normal",
  },
  {
    id: "dark/brand-on-canvas",
    theme: "dark",
    foreground: "brand",
    background: "canvas",
    level: "normal",
  },
  {
    id: "dark/attention-fg-on-attention",
    theme: "dark",
    foreground: "attentionForeground",
    background: "attention",
    level: "normal",
  },
  {
    id: "dark/attention-on-canvas",
    theme: "dark",
    foreground: "attention",
    background: "canvas",
    level: "normal",
  },
  {
    id: "dark/focus-on-canvas",
    theme: "dark",
    foreground: "focus",
    background: "canvas",
    level: "ui",
  },
  {
    id: "dark/border-on-canvas",
    theme: "dark",
    foreground: "border",
    background: "canvas",
    level: "ui",
  },
  // Dark — status
  {
    id: "dark/success-fg-on-surface",
    theme: "dark",
    foreground: "successForeground",
    background: "successSurface",
    level: "normal",
  },
  {
    id: "dark/warning-fg-on-surface",
    theme: "dark",
    foreground: "warningForeground",
    background: "warningSurface",
    level: "normal",
  },
  {
    id: "dark/danger-fg-on-surface",
    theme: "dark",
    foreground: "dangerForeground",
    background: "dangerSurface",
    level: "normal",
  },
  {
    id: "dark/info-fg-on-surface",
    theme: "dark",
    foreground: "infoForeground",
    background: "infoSurface",
    level: "normal",
  },
  {
    id: "dark/unknown-fg-on-surface",
    theme: "dark",
    foreground: "unknownForeground",
    background: "unknownSurface",
    level: "normal",
  },
];

export const ZAIN_TYPOGRAPHY = {
  sans: 'Inter, "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  scalePx: [12, 13, 14, 16, 20, 24] as const,
  codePx: 13,
  licenses: {
    Inter: "OFL-1.1",
    "JetBrains Mono": "OFL-1.1",
  },
} as const;

export const ZAIN_SPACING_PX = [4, 8, 12, 16, 24, 32, 48] as const;

export const ZAIN_RADIUS_PX = [4, 6, 10] as const;

export const ZAIN_MOTION = {
  microMs: 120,
  panelMs: 200,
  easing: "cubic-bezier(0, 0, 0.2, 1)",
  honorReducedMotion: true,
} as const;

export const ZAIN_FOCUS = {
  ringWidthPx: 2,
  offsetPx: 2,
  /** Uses brand color; never removed on keyboard focus. */
  colorToken: "focus" as const,
} as const;
