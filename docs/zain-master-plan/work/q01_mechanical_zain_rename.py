#!/usr/bin/env python3
# Mechanical donor → Zain identity rename (DEC-17).
# Preserves THIRD_PARTY/t3code and root NOTICE provenance files.
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]

SKIP_DIR_NAMES = {
    ".git",
    "node_modules",
    "THIRD_PARTY",
    "third_party",
    "target",
    "dist",
    "out",
    "coverage",
    ".turbo",
    ".next",
    "docs/vendor/t3code",  # handled via path prefix
}

SKIP_PATH_PREFIXES = (
    "THIRD_PARTY/",
    "third_party/",
    "docs/vendor/t3code/",
    "docs/zain-master-plan/work/DEC-17",
    "docs/zain-master-plan/work/q01_mechanical_zain_rename.py",
    "docs/acquisition/",  # historical donor research
    "research/",
)

# Text extensions / names to rewrite
TEXT_SUFFIXES = {
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
    ".jsonc",
    ".md",
    ".mdx",
    ".yml",
    ".yaml",
    ".toml",
    ".rs",
    ".css",
    ".scss",
    ".html",
    ".htm",
    ".svg",
    ".txt",
    ".xml",
    ".plist",
    ".ps1",
    ".sh",
    ".bash",
    ".zsh",
    ".fish",
    ".cmd",
    ".bat",
    ".ini",
    ".cfg",
    ".conf",
    ".lock",
    ".gradle",
    ".properties",
    ".env",
    ".example",
    ".gitignore",
    ".gitattributes",
    ".editorconfig",
    ".npmrc",
    ".nvmrc",
}

TEXT_NAMES = {
    "Dockerfile",
    "Makefile",
    "LICENSE",
    "NOTICE",
    "AGENTS.md",
    "CLAUDE.md",
    "README",
    "Cargo.toml",
    "Cargo.lock",
}

# Longest-first replacements for product identity.
REPLACEMENTS: list[tuple[str, str]] = [
    ("@t3tools/", "@thehalfmoon/"),
    ("T3Tools.T3Code", "io.github.thehalfmoon.zain"),
    ("com.t3tools.t3code", "io.github.thehalfmoon.zain"),
    ("T3CODE_", "ZAIN_"),
    ("t3code-dev", "zain-dev"),
    ("t3code-server", "zain-server"),
    ("t3code.server", "zain.server"),
    ("oxlint-plugin-t3code", "oxlint-plugin-zain"),
    ("t3-resource-monitor", "zain-resource-monitor"),
    ("t3-code", "zain"),
    ("T3 Code (Beta)", "Zain"),
    ("T3 Code", "Zain"),
    ("T3CODE", "ZAIN"),
    ("t3code", "zain"),
    ("T3Code", "Zain"),
    ("refs/t3/", "refs/zain/"),
    ("x-t3-", "x-zain-"),
    ("X-T3-", "X-Zain-"),
    ("~/.t3", "~/.zain-ide"),
    ("$HOME/.t3", "$HOME/.zain-ide"),
    ("%USERPROFILE%\\.t3", "%USERPROFILE%\\.zain-ide"),
    # Keep pingdotgg/t3code URL citations for provenance; do not rewrite to Zain.
    ("app.t3.codes", "app.zain.local"),  # no public domain yet (N-01/N-02)
    ("t3.codes", "zain.local"),
    ('"name": "t3"', '"name": "zain"'),
    ('"bin": {\n    "t3":', '"bin": {\n    "zain":'),
    ("bin.t3", "bin.zain"),
    ("mcp__t3-code__", "mcp__zain__"),
    ("mcp_servers.t3-code", "mcp_servers.zain"),
    ("t3_thread_", "zain_thread_"),
    ("t3_queue", "zain_queue"),
    ("t3_pending_request", "zain_pending_request"),
    ("t3_thread_transfer", "zain_thread_transfer"),
    ("t3_thread_launch", "zain_thread_launch"),
    ("t3Home", "zainHome"),
]

PATH_RENAMES: list[tuple[str, str]] = [
    ("oxlint-plugin-t3code", "oxlint-plugin-zain"),
    ("t3.json", "zainide.json"),
    ("scripts/npm-launcher/t3.mjs", "scripts/npm-launcher/zain.mjs"),
]


def should_skip(rel: str) -> bool:
    norm = rel.replace("\\", "/")
    if any(norm.startswith(p) for p in SKIP_PATH_PREFIXES):
        return True
    parts = norm.split("/")
    for p in parts:
        if p in {".git", "node_modules", "target", "dist", "THIRD_PARTY"}:
            return True
    return False


def is_text_file(path: Path) -> bool:
    if path.suffix.lower() in TEXT_SUFFIXES:
        return True
    if path.name in TEXT_NAMES:
        return True
    # extensionless scripts under scripts/
    if path.suffix == "" and "scripts" in path.parts:
        return True
    return False


def rewrite_text(content: str) -> tuple[str, int]:
    count = 0
    out = content
    for old, new in REPLACEMENTS:
        if old in out:
            n = out.count(old)
            out = out.replace(old, new)
            count += n
    return out, count


def main() -> int:
    files_touched = 0
    replacements = 0
    for dirpath, dirnames, filenames in os.walk(ROOT):
        rel_dir = os.path.relpath(dirpath, ROOT).replace("\\", "/")
        if rel_dir == ".":
            rel_dir = ""
        # prune
        pruned = []
        for d in list(dirnames):
            candidate = f"{rel_dir}/{d}" if rel_dir else d
            if should_skip(candidate) or d in {".git", "node_modules", "THIRD_PARTY", "target", "dist"}:
                continue
            if candidate.startswith("docs/vendor/t3code"):
                continue
            pruned.append(d)
        dirnames[:] = pruned

        for name in filenames:
            path = Path(dirpath) / name
            rel = path.relative_to(ROOT).as_posix()
            if should_skip(rel):
                continue
            if not is_text_file(path):
                continue
            try:
                raw = path.read_bytes()
            except OSError:
                continue
            # skip likely binary
            if b"\0" in raw[:4096]:
                continue
            for enc in ("utf-8", "utf-8-sig", "latin-1"):
                try:
                    text = raw.decode(enc)
                    used = enc
                    break
                except UnicodeDecodeError:
                    text = None
                    used = None
            if text is None:
                continue
            new_text, n = rewrite_text(text)
            if n:
                path.write_text(new_text, encoding="utf-8", newline="\n")
                files_touched += 1
                replacements += n

    # Path renames after content rewrite
    for old, new in PATH_RENAMES:
        src = ROOT / old
        dst = ROOT / new
        if src.exists():
            dst.parent.mkdir(parents=True, exist_ok=True)
            if dst.exists():
                print(f"WARN: destination exists, skip rename {old} -> {new}", file=sys.stderr)
            else:
                src.rename(dst)
                print(f"renamed {old} -> {new}")

    print(f"files_touched={files_touched} replacements={replacements}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
