// Pure path normalization and relative target computation for DeskGate.
// Does NOT confer security authority; Core + fs-gate perform handle-relative verification.

export function normalizeLexicalPath(rawPath: string): string {
  const slashReplaced = rawPath.trim().replace(/\\/gu, "/");
  if (slashReplaced.length === 0) return "";
  const isUnc = slashReplaced.startsWith("//");
  const withoutTrailing =
    slashReplaced.length > 1 ? slashReplaced.replace(/\/+$/u, "") : slashReplaced;

  const driveMatch = /^([A-Za-z]):(\/.*)?$/u.exec(withoutTrailing);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toLowerCase()}:`;
    const rest = driveMatch[2] ?? "";
    const parts = normalizeSegments(rest, rest.startsWith("/"));
    return rest.startsWith("/") ? `${drive}/${parts.join("/")}` : `${drive}${parts.join("/")}`;
  }

  if (isUnc) {
    const parts = normalizeSegments(withoutTrailing.slice(2), true);
    return `//${parts.join("/")}`;
  }

  const rooted = withoutTrailing.startsWith("/");
  const parts = normalizeSegments(withoutTrailing, rooted);
  return rooted ? `/${parts.join("/")}` : parts.join("/");
}

function normalizeSegments(raw: string, rooted: boolean): Array<string> {
  const stack: Array<string> = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!rooted) {
        stack.push("..");
      }
    } else {
      stack.push(seg);
    }
  }
  return stack;
}

export function isCaseInsensitivePlatformPath(normalized: string): boolean {
  return /^[a-z]:/u.test(normalized) || normalized.startsWith("//");
}

export function computeWorkspaceRelativePath(
  workspaceRoot: string,
  resolvedTarget: string,
): { readonly insideWorkspace: boolean; readonly relativePath: string } {
  const normRoot = normalizeLexicalPath(workspaceRoot);
  const normTarget = normalizeLexicalPath(resolvedTarget);
  const cmpRoot = isCaseInsensitivePlatformPath(normRoot) ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = isCaseInsensitivePlatformPath(normTarget)
    ? normTarget.toLowerCase()
    : normTarget;

  if (cmpTarget === cmpRoot) {
    return { insideWorkspace: true, relativePath: "." };
  }
  const rootPrefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  if (cmpTarget.startsWith(rootPrefix)) {
    const rel = normTarget.slice(normRoot.endsWith("/") ? normRoot.length : normRoot.length + 1);
    return { insideWorkspace: true, relativePath: rel.length === 0 ? "." : rel };
  }
  return { insideWorkspace: false, relativePath: normTarget };
}

export function isSensitiveUserPathHint(rawOrResolved: string): boolean {
  const norm = normalizeLexicalPath(rawOrResolved).toLowerCase();
  return (
    norm.includes("/.ssh/") ||
    norm.endsWith("/.ssh") ||
    norm.startsWith(".ssh/") ||
    norm.includes("/.gnupg/") ||
    norm.endsWith("/.gnupg") ||
    norm.includes("/.aws/credentials") ||
    norm.endsWith("/.aws/config") ||
    norm.endsWith("/.kube/config") ||
    norm.endsWith("/.docker/config.json") ||
    norm.endsWith("/.git-credentials") ||
    norm.endsWith("/.npmrc") ||
    norm.endsWith("/.netrc") ||
    norm.endsWith("/.pypirc")
  );
}
