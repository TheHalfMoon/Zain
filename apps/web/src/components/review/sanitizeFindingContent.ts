import type { CodeReviewFinding } from "@thehalfmoon/contracts";
import DOMPurify from "dompurify";

const SAFE_HTTP_URL_PROTOCOL_RE = /^https?:$/i;
const ALLOWED_SANITIZER_TAGS = [
  "p",
  "br",
  "strong",
  "em",
  "code",
  "pre",
  "span",
  "a",
  "ul",
  "ol",
  "li",
];
const ALLOWED_SANITIZER_ATTRS = ["href", "target", "rel", "class", "title"];

export interface SanitizeFindingOptions {
  /**
   * Test-only mutation-control switch for `ZCR-T15` verifying that disabling sanitization
   * causes the DOM test harness to fail. Throws unconditionally in production builds.
   */
  readonly __unsafeBypassSanitizerForMutationTest?: boolean;
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseAllowedHttpUrl(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_HTTP_URL_PROTOCOL_RE.test(parsed.protocol)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function renderInlineSafeMarkdown(rawSegment: string): string {
  const inlineCodeTokens: Array<string> = [];
  const withCodePlaceholders = rawSegment.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const token = `\u0000CODE${inlineCodeTokens.length}\u0000`;
    inlineCodeTokens.push(
      `<code class="rounded bg-muted px-1 py-0.5 font-mono text-2xs">${escapeHtmlText(code)}</code>`,
    );
    return token;
  });

  const linkTokens: Array<string> = [];
  const withLinkPlaceholders = withCodePlaceholders.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_m, rawLabel: string, rawHref: string) => {
      const token = `\u0000LINK${linkTokens.length}\u0000`;
      const safeUrl = parseAllowedHttpUrl(rawHref);
      const safeLabel = escapeHtmlText(rawLabel);
      if (safeUrl !== null) {
        linkTokens.push(
          `<a href="${escapeHtmlText(safeUrl)}" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2">${safeLabel}</a>`,
        );
      } else {
        linkTokens.push(
          `<span class="underline decoration-dotted text-muted-foreground" title="Blocked unsafe URI scheme">${safeLabel} (blocked link)</span>`,
        );
      }
      return token;
    },
  );

  let html = escapeHtmlText(withLinkPlaceholders);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\n/g, "<br>");

  html = html.replace(/\u0000LINK(\d+)\u0000/g, (_m, idxText: string) => {
    return linkTokens[Number(idxText)] ?? "";
  });
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxText: string) => {
    return inlineCodeTokens[Number(idxText)] ?? "";
  });
  return html;
}

/**
 * Renders model-authored code review content as inert HTML (`ZCR-T15`).
 * Raw HTML/script tags become escaped text and non-HTTP(S) URI schemes
 * (`command:`, `javascript:`, `data:`, `vbscript:`, `file:`) are stripped.
 */
export function sanitizeFindingHtml(raw: string, options?: SanitizeFindingOptions): string {
  if (options?.__unsafeBypassSanitizerForMutationTest === true) {
    if (import.meta.env.PROD) {
      throw new Error("Unsafe finding sanitizer bypass is forbidden in production builds.");
    }
    return raw.replace(
      /\[([^\]]+)\]\(([^)\s]+)\)/g,
      (_m, label: string, href: string) => `<a href="${href}">${label}</a>`,
    );
  }

  const parts: Array<string> = [];
  const fencedBlockRe = /```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  for (const match of raw.matchAll(fencedBlockRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parts.push(renderInlineSafeMarkdown(raw.slice(lastIndex, start)));
    }
    const codeBody = match[1] ?? "";
    parts.push(
      `<pre class="my-1.5 overflow-x-auto rounded border border-border/60 bg-muted/40 p-2 font-mono text-2xs"><code>${escapeHtmlText(codeBody)}</code></pre>`,
    );
    lastIndex = start + match[0].length;
  }
  if (lastIndex < raw.length) {
    parts.push(renderInlineSafeMarkdown(raw.slice(lastIndex)));
  }

  const candidateHtml = parts.join("");
  if (typeof document === "undefined") {
    return DOMPurify.sanitize(candidateHtml, {
      ALLOWED_TAGS: ALLOWED_SANITIZER_TAGS,
      ALLOWED_ATTR: ALLOWED_SANITIZER_ATTRS,
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
    });
  }

  const fragment = DOMPurify.sanitize(candidateHtml, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ALLOWED_SANITIZER_TAGS,
    ALLOWED_ATTR: ALLOWED_SANITIZER_ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
  });
  for (const anchor of Array.from(fragment.querySelectorAll("a"))) {
    const safeUrl = parseAllowedHttpUrl(anchor.getAttribute("href") ?? "");
    if (safeUrl === null) {
      const replacement = document.createElement("span");
      replacement.textContent = anchor.textContent ?? "";
      anchor.replaceWith(replacement);
      continue;
    }
    anchor.setAttribute("href", safeUrl);
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
  }
  const host = document.createElement("div");
  host.append(fragment);
  return host.innerHTML;
}

function stripControlAndWhitespace(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) > 32) {
      out += raw[i];
    }
  }
  return out;
}

function sanitizeHoverMarkdownText(raw: string): string {
  const safeInlineLinks: Array<string> = [];
  // Neutralize CommonMark reference link definitions pointing to non-HTTP(S) schemes.
  const withoutUnsafeDefs = raw.replace(
    /^([ \t]{0,3}\[[^\]]+\]:[ \t]*)([^\r\n]+)/gmu,
    (_m, prefix: string, rawTarget: string) => {
      const strippedTarget =
        rawTarget
          .trim()
          .replace(/^<([^>]+)>.*/u, "$1")
          .split(/\s+/u)[0] ?? "";
      const safeUrl = parseAllowedHttpUrl(stripControlAndWhitespace(strippedTarget));
      return safeUrl !== null ? `${prefix}${safeUrl}` : `${prefix}(blocked link)`;
    },
  );
  // Tokenize strictly valid inline [label](https?://...) links (optional quotes/title discarded),
  // neutralize any non-HTTP(S) inline links (`[label](unsafe)` -> `label (blocked link)`),
  // and neutralize bare GFM autolinkable `mailto:` tokens before bracket/angle escaping.
  const withTokenizedHttpLinks = withoutUnsafeDefs
    .replace(
      /(?<!!)\[([^\]\r\n]+)\]\(\s*<?([^)\r\n]+?)>?(?:\s+["'][^"'\r\n]*["'])?\s*\)/gu,
      (_fullMatch, label: string, rawHref: string) => {
        const destToken = rawHref.trim().split(/\s+/u)[0] ?? "";
        const safeUrl = parseAllowedHttpUrl(stripControlAndWhitespace(destToken));
        const safeLabel = label.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        if (safeUrl === null) {
          return `${safeLabel} (blocked link)`;
        }
        const token = `\u0000HOVERLINK${safeInlineLinks.length}\u0000`;
        safeInlineLinks.push(`[${safeLabel}](${safeUrl})`);
        return token;
      },
    )
    .replace(/\bmailto:/giu, "mailto&#58;");

  // Escape raw HTML, GFM email autolink triggers (`@`), AND any remaining `[` brackets so
  // obfuscated links, bare/angle mailto autolinks, image embeds, and `[text][ref]` syntax
  // cannot become clickable links in Monaco hover.
  const escaped = withTokenizedHttpLinks
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll("@", "&#64;");

  return escaped.replace(/\u0000HOVERLINK(\d+)\u0000/gu, (_m, idxText: string) => {
    return safeInlineLinks[Number(idxText)] ?? "";
  });
}

/**
 * Produces strictly untrusted Monaco hover markdown (`isTrusted: false`, `supportHtml: false`)
 * with unsafe command/script links and raw HTML neutralized.
 */
export function toSafeMonacoHoverMarkdown(finding: CodeReviewFinding): {
  readonly value: string;
  readonly isTrusted: false;
  readonly supportHtml: false;
} {
  const header = `[${finding.severity.toUpperCase()}] ${finding.category} · ${finding.rule.source}`;
  const body = sanitizeHoverMarkdownText(finding.content);
  return {
    value: `**${sanitizeHoverMarkdownText(header)}**\n\n${body}`,
    isTrusted: false,
    supportHtml: false,
  };
}
