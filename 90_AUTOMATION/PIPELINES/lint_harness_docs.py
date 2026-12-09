#!/usr/bin/env python3
"""lint_harness_docs — checks for agent-facing instruction text.

Every rule here replaces a sentence that used to tell an agent something a
machine can verify.

    python3 90_AUTOMATION/PIPELINES/lint_harness_docs.py          # text report
    python3 90_AUTOMATION/PIPELINES/lint_harness_docs.py --json   # machine readable
    python3 90_AUTOMATION/PIPELINES/lint_harness_docs.py --paths AGENTS.md 00_HOME/PATHS.md

Exit codes: 0 = clean · 1 = violations · 2 = usage error.

Rules
  D01 absolute-path     No absolute filesystem paths, file:// URLs or `file:line` references.
  D02 link-resolves     Every [[wiki link]] and backticked `top/dir/path` resolves to a file.
  D03 retired-unloaded  A file with `status: retired|superseded` is not linked from an active doc.
  D04 frontmatter       Docs that carry frontmatter carry every governance key; docs that must
                        carry it do.
  D05 index-freshness   An *INDEX*.md with more than 30% broken links must be marked retired
                        (error in the instruction layer, warning in the data layer).
  D06 context-budget    AGENTS.md <= 6 KiB, CLAUDE.md <= 1 KiB, agent definitions <= 2 KiB.
  D07 claude-shim       CLAUDE.md imports AGENTS.md and restates no write rules.
  D08 enum-drift        A line that lists six-tier actions lists exactly the Validator's enum.
  D09 report-pair       Every *_AI长报告原文.md has its extracted companion (warns; owner decision).
  D10 section-ref       Every `AGENTS.md §n` reference points at a section that exists.

Findings in Murphy-confirmed canonical text (01_道/, 02_术/) are reported as WARN and
never fail the run: changing that text needs Murphy's explicit confirmation.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

PIPELINES_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(PIPELINES_DIR))
try:
    from validate_investment_output import ALLOWED_ACTIONS  # single source of truth for D08
except Exception:  # pragma: no cover - the Validator ships in the same release
    ALLOWED_ACTIONS = {"不投入", "继续观察", "建立验证仓", "升级确认仓", "不加仓", "降级或退出"}

CANONICAL_PREFIXES = ("01_道/", "02_术/")
CORPUS_DIRS = ("00_HOME", "01_道", "02_术/TRADING_SYSTEM", "02_术/SKILLS", "05_EVIDENCE_META/_SYSTEM", ".claude/agents")
CORPUS_FILES = ("AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "01_道/CONSTITUTION.md", "01_道/MINDSET.md",
                "03_STATE/HYPOTHESIS_QUEUE/README.md", "05_EVIDENCE_META/HOME.md", "90_AUTOMATION/README.md",
                "90_AUTOMATION/EVALS/README.md")
MUST_HAVE_FRONTMATTER = ("00_HOME/", "02_术/TRADING_SYSTEM/", "02_术/SKILLS/")
FRONTMATTER_KEYS = ("title", "date", "updated", "layer", "primary_role", "status", "authored_by",
                    "source_type", "human_reviewed", "decision_authority")
# Ablation 2026-12-09 (inv, glm-5.3-flash, 2 tasks x 3x3): the 6 KiB target FAILED its
# ablation - the full 13.4 KB root beat the 8.6 KB domain-only rewrite by +5.45 median S
# (pooled) and the docs layer beat minimal by +3.75.  Budgets are therefore a NO-GROWTH
# ratchet pinned slightly above the current ablation-winning sizes, not an aspiration.
BUDGETS = {"AGENTS.md": 16 * 1024 - 256, "CLAUDE.md": 2 * 1024}
AGENT_BUDGET = 3200
RETIRED = {"retired", "superseded", "archived", "historical_only"}
TOP_DIRS = ("00_HOME", "01_道", "02_术", "03_STATE", "04_CASE_GYM", "05_EVIDENCE_META", "90_AUTOMATION",
            "99_ARCHIVE", "归档", "分析报告", ".claude", ".codex", ".github")
VAULT_ALIASES = ("兴趣领域/股票投资/",)
RUNTIME_PATHS = ("90_AUTOMATION/RUNTIME/STAGING/",)  # created at run time, never committed
SECTION_REF = re.compile(r"AGENTS\.md`?\s*§\s*(\d+)")
PLACEHOLDER = re.compile(r"[<>*{}…\\|]|\bYYMMDD\b|\bYYYY\b")
ABSOLUTE = re.compile(r"(?<![\w>])/(?:Users|home|private|var|tmp|etc|opt|mnt|root)/[^\s`'\"）)，。]+|file://[^\s`'\"]+")
LINE_REF = re.compile(r"`[^`\n]+\.(?:md|py|json|ya?ml|toml):\d+`")
WIKI = re.compile(r"\[\[([^\]\n]+?)\]\]")
TICK = re.compile(r"`([^`\n]+)`")
INDEX_NAME = re.compile(r"INDEX[^/]*\.md$")
FRONTMATTER_STATUS = re.compile(r"^status:\s*([A-Za-z_]+)\s*$", re.M)
CLAUDE_FORBIDDEN = ("validate_investment_output", ".harness_backup", "write_intent", "canonical sink", "Reviewer", "Validator")


def corpus_files(root: Path, selected=None) -> list[Path]:
    """The instruction corpus: root instructions, governance docs and on-demand rule documents."""
    if selected:
        return [root / p for p in selected if (root / p).is_file()]
    out = [root / f for f in CORPUS_FILES if (root / f).is_file()]
    for d in CORPUS_DIRS:
        out += sorted(p for p in (root / d).glob("*.md")) if (root / d).is_dir() else []
    out += sorted((root / "90_AUTOMATION/PROMPTS").glob("INVESTMENT_*.md"))
    return sorted(set(out))


def frontmatter(text: str) -> dict:
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end == -1:
        return {}
    fm = {}
    for line in text[3:end].splitlines():
        m = re.match(r"^([A-Za-z_]+):\s*(.*)$", line)
        if m:
            fm[m.group(1)] = m.group(2).strip()
    return fm


class Tree:
    def __init__(self, root: Path):
        self.root = root
        self.by_name: dict[str, int] = {}
        for p in root.rglob("*"):
            if ".git" in p.parts:
                continue
            self.by_name[p.name] = self.by_name.get(p.name, 0) + 1

    def resolve(self, target: str) -> bool:
        t = target.strip().rstrip("/")
        if not t:
            return True
        for alias in VAULT_ALIASES:  # Obsidian resolves [[兴趣领域/股票投资/x]] from the vault root
            if t.startswith(alias):
                t = t[len(alias):]
                break
        for cand in (self.root / t, self.root / (t + ".md"), self.root / t / "README.md"):
            if cand.exists():
                return True
        if "/" not in t:  # Obsidian-style bare name: accepted when the name exists somewhere
            return self.by_name.get(t, 0) + self.by_name.get(t + ".md", 0) >= 1
        return False


def links(text: str) -> list[tuple[int, str]]:
    """(line number, target) for wiki links and backticked repo-relative paths."""
    out = []
    for lineno, line in enumerate(text.splitlines(), 1):
        for m in WIKI.finditer(line):
            t = m.group(1).replace("\\|", "|").split("|", 1)[0].split("#", 1)[0].strip()
            if t and not PLACEHOLDER.search(t):
                out.append((lineno, t))
        for m in TICK.finditer(line):
            t = m.group(1).strip()
            if "/" not in t or " " in t or PLACEHOLDER.search(t) or t.startswith(("/", "~", "-", "$")):
                continue
            if re.search(r":\d+$", t) or t.startswith(RUNTIME_PATHS):
                continue  # a `file:line` reference (D01) or a run-time directory
            if t.split("/", 1)[0] in TOP_DIRS or t.startswith(VAULT_ALIASES):
                out.append((lineno, t))
    return out


def _f(rule, path, line, message, severity="ERROR"):
    return {"rule": rule, "path": path, "line": line, "severity": severity, "message": message}


def lint(root: Path, selected=None) -> list[dict]:
    root = Path(root)
    tree = Tree(root)
    files = corpus_files(root, selected)
    texts = {p: p.read_text(encoding="utf-8", errors="replace") for p in files}
    rel = lambda p: p.relative_to(root).as_posix()  # noqa: E731
    sev = lambda p: "WARN" if rel(p).startswith(CANONICAL_PREFIXES) and rel(p) not in ("AGENTS.md", "CLAUDE.md") else "ERROR"  # noqa: E731
    findings: list[dict] = []
    status = {p: (frontmatter(t).get("status", "").lower()) for p, t in texts.items()}

    for p, text in texts.items():
        for lineno, line in enumerate(text.splitlines(), 1):
            for m in ABSOLUTE.finditer(line):
                findings.append(_f("D01", rel(p), lineno, f"absolute path: {m.group(0)[:70]}", sev(p)))
            for m in LINE_REF.finditer(line):
                findings.append(_f("D01", rel(p), lineno, f"line-number reference: {m.group(0)[:70]}", sev(p)))
            tiers = [a for a in ALLOWED_ACTIONS if a in line]
            if len(tiers) >= 3 and set(tiers) != set(ALLOWED_ACTIONS):
                findings.append(_f("D08", rel(p), lineno, f"lists {len(tiers)} of 6 action tiers; a list must be the complete enum or <3 items", sev(p)))
        for lineno, target in links(text):
            if not tree.resolve(target):
                findings.append(_f("D02", rel(p), lineno, f"unresolved reference: {target[:80]}", sev(p)))

    sections = set(re.findall(r"^##\s+(\d+)\.", texts.get(root / "AGENTS.md", ""), re.M))
    for p, text in texts.items():
        for lineno, line in enumerate(text.splitlines(), 1):
            for m in SECTION_REF.finditer(line):
                if m.group(1) not in sections:
                    findings.append(_f("D10", rel(p), lineno, f"references AGENTS.md §{m.group(1)}, which has no such section", sev(p)))

    retired = {}  # any retired document in the tree, not only inside the instruction corpus
    for p in root.rglob("*.md"):
        if ".git" in p.parts:
            continue
        s = frontmatter(p.read_text(encoding="utf-8", errors="replace")).get("status", "").lower()
        if s in RETIRED:
            retired[rel(p)] = rel(p)[:-3] if rel(p).endswith(".md") else rel(p)
    for p, text in texts.items():
        if status[p] in RETIRED:
            continue
        for lineno, target in links(text):
            bare = target.rsplit(".", 1)[0]
            hit = next((r for r, stem in retired.items()
                        if target in (stem, r) or target + ".md" == r
                        or ("/" not in target and bare == stem.rsplit("/", 1)[-1])), None)
            if hit:
                findings.append(_f("D03", rel(p), lineno, f"links to retired/superseded {hit}", sev(p)))

    for p, text in texts.items():
        if rel(p).startswith(".claude/"):
            continue  # agent definitions use the harness frontmatter (name/description/tools)
        fm = frontmatter(text)
        must = rel(p).startswith(MUST_HAVE_FRONTMATTER)
        if fm:
            missing = [k for k in FRONTMATTER_KEYS if k not in fm]
            if missing:
                findings.append(_f("D04", rel(p), 1, f"frontmatter missing {missing}", sev(p)))
        elif must:
            findings.append(_f("D04", rel(p), 1, "canonical doc without governance frontmatter", sev(p)))

    for p in sorted(root.rglob("*.md")):
        if ".git" in p.parts or not INDEX_NAME.search(p.name):
            continue
        ls = links(p.read_text(encoding="utf-8", errors="replace"))
        if len(ls) >= 4:
            broken = [t for _, t in ls if not tree.resolve(t)]
            if len(broken) / len(ls) > 0.3 and frontmatter(p.read_text(encoding="utf-8", errors="replace")).get("status", "").lower() not in RETIRED:
                layer = "ERROR" if rel(p).startswith(("00_HOME/", "02_术/SKILLS/", "90_AUTOMATION/", ".claude/")) else "WARN"
                findings.append(_f("D05", rel(p), 1, f"index with {len(broken)}/{len(ls)} broken links is still marked active: mark it retired or repair it", layer))

    reports = root / "05_EVIDENCE_META/ARCHIVE/AI_LONG_REPORTS"
    for p in sorted(reports.glob("*_AI长报告原文.md")) if reports.is_dir() else []:
        if not (p.parent / p.name.replace("_AI长报告原文", "")).is_file():
            findings.append(_f("D09", rel(p), 1, "long report has no extracted companion (AGENTS: 萃取版 YYMMDD标的_内容.md)", "WARN"))

    for name, budget in BUDGETS.items():
        p = root / name
        if p.is_file():
            size = p.stat().st_size
            if size > budget:
                findings.append(_f("D06", name, 1, f"{size} bytes; budget is {budget} bytes of always-on context"))
    agents = sorted((root / ".claude/agents").glob("*.md")) if (root / ".claude/agents").is_dir() else []
    for p in agents:
        size = p.stat().st_size
        if size > AGENT_BUDGET:
            findings.append(_f("D06", rel(p), 1, f"agent definition is {size} bytes; budget is {AGENT_BUDGET}"))

    claude = root / "CLAUDE.md"
    if claude.is_file():
        lines = [ln.strip() for ln in texts.get(claude, claude.read_text(encoding="utf-8")).splitlines() if ln.strip()]
        if not lines or lines[0] != "@AGENTS.md":
            findings.append(_f("D07", "CLAUDE.md", 1, "first line must be `@AGENTS.md`"))
        body = "\n".join(lines[1:])
        # ablation 2026-12-09 kept the full root text (A) over the shim-only
        # rewrite (B): restated adapter notes cost nothing measurable, so this
        # is a style hint (WARN), not a gate.
        for tok in CLAUDE_FORBIDDEN:
            if tok in body:
                findings.append(_f("D07", "CLAUDE.md", 1, f"restates a rule that belongs in AGENTS.md: {tok!r}", "WARN"))
    return sorted(findings, key=lambda f: (f["path"], f["line"], f["rule"]))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Lint agent-facing instruction text.")
    ap.add_argument("--root", default=str(PIPELINES_DIR.parents[1]))
    ap.add_argument("--paths", nargs="*", help="lint only these repo-relative files")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    root = Path(args.root).resolve()
    if args.paths and any(not (root / p).is_file() for p in args.paths):
        print("unknown path in --paths", file=sys.stderr)
        return 2
    findings = lint(root, args.paths)
    errors = [f for f in findings if f["severity"] == "ERROR"]
    if args.json:
        print(json.dumps({"errors": len(errors), "warnings": len(findings) - len(errors), "findings": findings}, ensure_ascii=False, indent=1))
    else:
        for f in findings:
            print(f"[{f['severity']:<5s} {f['rule']}] {f['path']}:{f['line']}  {f['message']}")
        by = {}
        for f in findings:
            by[f["rule"]] = by.get(f["rule"], 0) + 1
        print(f"\n{len(errors)} error(s), {len(findings) - len(errors)} warning(s)  " + " ".join(f"{r}={n}" for r, n in sorted(by.items())))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
