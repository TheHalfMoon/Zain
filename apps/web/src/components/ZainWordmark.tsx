import type { SVGProps } from "react";

/** Product wordmark — must spell Zain, never donor letterforms. */
export function ZainWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 0 56 20"
      xmlns="http://www.w3.org/2000/svg"
      role={props["aria-label"] || props["aria-hidden"] ? props.role : "img"}
    >
      {props["aria-hidden"] ? null : <title>{props["aria-label"] ?? "Zain"}</title>}
      <text
        x="0"
        y="15.5"
        fill="currentColor"
        fontFamily="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
        fontSize="16"
        fontWeight="650"
        letterSpacing="-0.03em"
      >
        Zain
      </text>
    </svg>
  );
}
