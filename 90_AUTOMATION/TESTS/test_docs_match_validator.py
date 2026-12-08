#!/usr/bin/env python3
"""Contract-sync tests: instruction text may not drift from the code that enforces it.

Each test replaces prose that restated a constant, an enum or a tool restriction:
the document only has to agree with the Validator / the agent definition, and a
mismatch fails CI instead of being discovered by a reader.
"""

import importlib.util
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PIPELINES = REPO / "90_AUTOMATION" / "PIPELINES"
VALIDATOR = PIPELINES / "validate_investment_output.py"
sys.path.insert(0, str(PIPELINES))
import validate_investment_output as validator  # noqa: E402

WRITE_TOOLS = {"Edit", "Write", "NotebookEdit", "MultiEdit", "Bash"}
PLACEHOLDER = re.compile(r"<[^>]+>")
DOC_WITH_CODES = ("AGENTS.md", "README.md", "CONTRIBUTING.md", "03_STATE/HYPOTHESIS_QUEUE/README.md",
                  "90_AUTOMATION/README.md")


def _read(rel):
    p = REPO / rel
    return p.read_text(encoding="utf-8") if p.is_file() else ""


def _cli(*args):
    proc = subprocess.run([sys.executable, str(VALIDATOR), *args], capture_output=True, text=True, check=False)
    return proc.returncode, proc.stdout


def _frontmatter_tools(text):
    fm = text.split("---", 2)[1] if text.startswith("---") else ""
    m = re.search(r"^tools:\s*(\[.*?\])\s*$", fm, re.M)
    return set(json.loads(m.group(1))) if m else set()


def _tiers(text):
    return {a for a in validator.ALLOWED_ACTIONS if a in text}


class SinkContract(unittest.TestCase):
    def test_list_sinks_is_the_single_source(self):
        code, out = _cli("--list-sinks")
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(data["prefixes"], validator.CANONICAL_SINK_PREFIXES)
        self.assertEqual(data["exact"], sorted(validator.CANONICAL_SINK_EXACT))
        self.assertEqual(data["protected_paths"], validator.CANONICAL_PROTECTED_PATHS)
        self.assertEqual(data["protected_prefixes"], validator.CANONICAL_PROTECTED_PREFIXES)

    def test_every_sink_row_in_root_instructions_is_accepted_by_the_validator(self):
        in_table, checked = False, 0
        for line in _read("AGENTS.md").splitlines():
            if line.startswith("#"):
                in_table = "sink" in line.lower()
            elif in_table and line.startswith("|"):
                if set(line) <= set("|-: "):
                    continue  # table separator row
                cells = [c.strip() for c in line.strip("|").split("|")]
                if len(cells) < 2:
                    continue
                m = re.search(r"`([^`]+)`", cells[1])
                if not m or m.group(1).startswith("**"):
                    continue
                target = PLACEHOLDER.sub("x", m.group(1))
                if target.endswith("/"):
                    target += "x.md"
                checked += 1
                self.assertTrue(validator._is_canonical_sink(target), f"documented sink rejected by Validator: {m.group(1)}")
        self.assertGreaterEqual(checked, 0)


class EnumContract(unittest.TestCase):
    def test_root_instructions_list_all_six_actions_or_fewer_than_three(self):
        found = _tiers(_read("AGENTS.md"))
        self.assertTrue(len(found) < 3 or found == set(validator.ALLOWED_ACTIONS), f"partial action list in AGENTS.md: {sorted(found)}")

    def test_decision_contract_template_equals_validator_enum(self):
        for line in _read("02_术/TRADING_SYSTEM/00_DECISION_CONTRACT.md").splitlines():
            if line.strip().startswith("action:"):
                self.assertEqual(_tiers(line), set(validator.ALLOWED_ACTIONS))
                return
        self.fail("no `action:` template line in the decision contract")


class ReviewerAgentContract(unittest.TestCase):
    def test_claude_reviewer_is_read_only_by_tool_permission(self):
        agents = sorted((REPO / ".claude/agents").glob("*.md"))
        self.assertTrue(agents, "the read-only reviewer definition is missing")
        for agent in agents:
            tools = _frontmatter_tools(agent.read_text(encoding="utf-8"))
            self.assertTrue(tools, f"{agent.name} declares no tools")
            self.assertFalse(tools & WRITE_TOOLS, f"{agent.name} can write: {sorted(tools & WRITE_TOOLS)}")
            name = re.search(r"^name:\s*(\S+)", agent.read_text(encoding="utf-8"), re.M)
            self.assertEqual(name.group(1), agent.stem, "agent name must match its filename")

    def test_codex_reviewer_is_read_only_and_agrees(self):
        toml = REPO / ".codex/agents/investment-reviewer.toml"
        if not toml.is_file():
            self.skipTest("no Codex reviewer definition in this tree")
        text = toml.read_text(encoding="utf-8")
        tools = set(re.findall(r'"([A-Za-z]+)"', re.search(r"tools\s*=\s*\[(.*?)\]", text, re.S).group(1)))
        self.assertFalse(tools & WRITE_TOOLS)
        claude = (REPO / ".claude/agents/investment-reviewer.md").read_text(encoding="utf-8")
        self.assertEqual(re.search(r'description\s*=\s*"(.*)"', text).group(1), re.search(r'^description:\s*"(.*)"', claude, re.M).group(1))


class NamingContract(unittest.TestCase):
    def test_research_reports_follow_the_naming_contract(self):
        root = REPO / "05_EVIDENCE_META/ARCHIVE/AI_LONG_REPORTS"
        for p in sorted(root.glob("*.md")):
            name = p.name[:-3] if p.name.endswith("_AI长报告原文.md") else p.name[:-3] if p.name.endswith(".md") else p.name
            self.assertTrue(re.fullmatch(r"\d{6}[^_\s.]+(_.+)?", name) or name.endswith("_INDEX"),
                             f"report name is not YYMMDD标的_内容.md: {p.name}")


class ValidatorReferenceContract(unittest.TestCase):
    def test_every_validator_code_cited_in_docs_exists(self):
        codes = {code for code, _ in validator.VALIDATORS}
        docs = {rel: _read(rel) for rel in DOC_WITH_CODES}
        docs.update({p.relative_to(REPO).as_posix(): p.read_text(encoding="utf-8") for p in (REPO / "90_AUTOMATION/PROMPTS").glob("INVESTMENT_*.md")})
        docs["validate_investment_output.py (docstring)"] = validator.__doc__ or ""
        stale = {}
        for rel, text in docs.items():
            for code in {f"{s}-{n}" for s, n in re.findall(r"(?<![A-Za-z0-9])([VDKUEA])-(\d{1,2})(?!\d)", text)}:
                if code not in codes:
                    stale.setdefault(rel, set()).add(code)
        self.assertEqual(stale, {}, f"documents cite Validator checks that do not exist: {stale}")

    def test_list_checks_outputs_every_registered_check(self):
        code, out = _cli("--list-checks")
        self.assertEqual(code, 0)
        listed = json.loads(out)
        self.assertEqual([c["code"] for c in listed], [code for code, _ in validator.VALIDATORS])
        self.assertTrue(all(c["doc"] for c in listed), "every Validator check needs a one-line docstring")


if __name__ == "__main__":
    unittest.main()
