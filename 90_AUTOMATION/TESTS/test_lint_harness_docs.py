#!/usr/bin/env python3
"""Unit tests for lint_harness_docs: one synthetic tree per rule."""

import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

PIPELINES = Path(__file__).resolve().parents[1] / "PIPELINES"
sys.path.insert(0, str(PIPELINES))
import lint_harness_docs as lint  # noqa: E402

FM = ("---\ntitle: t\ndate: 2026-01-01\nupdated: 2026-01-01\nlayer: META\nprimary_role: x\nstatus: {status}\n"
      "authored_by: human_ai\nsource_type: P0\nhuman_reviewed: true\ndecision_authority: operational\n---\n\n{body}\n")
CLEAN = {
    "AGENTS.md": "# AGENTS\n\nSee `00_HOME/PATHS.md` and [[01_道/CONSTITUTION]].\n",
    "CLAUDE.md": "@AGENTS.md\n",
    "00_HOME/PATHS.md": FM.format(status="active", body="# PATHS\n\n[[02_术/TRADING_SYSTEM/00_DECISION_CONTRACT]]\n"),
    "01_道/CONSTITUTION.md": FM.format(status="active", body="# Constitution\n"),
    "02_术/TRADING_SYSTEM/00_DECISION_CONTRACT.md": FM.format(status="active", body="# Contract\n"),
}


def tree(**overrides):
    root = Path(tempfile.mkdtemp(prefix="lint-harness-"))
    spec = dict(CLEAN)
    spec.update(overrides)
    for rel, content in spec.items():
        if content is None:
            continue
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    return root


def rules(root):
    return [f for f in lint.lint(root) if f["severity"] == "ERROR"]


class LintHarnessDocsTests(unittest.TestCase):
    def use(self, **overrides):
        root = tree(**overrides)
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        return root

    def main(self, *args):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = lint.main(list(args))
        return code, buf.getvalue()

    def test_clean_corpus_has_no_errors(self):
        self.assertEqual(rules(self.use()), [])

    def test_d01_absolute_path_and_line_reference(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\nSee /Users/someone/vault/x.md and `00_HOME/PATHS.md:12`.\n"})
        got = [(f["rule"], f["line"]) for f in rules(root)]
        self.assertEqual(got, [("D01", 3), ("D01", 3)])

    def test_d02_unresolved_links(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\n[[00_HOME/NOPE]] and `03_STATE/MISSING.md` but [[CONSTITUTION]] is fine,\n"
                           "and `<target_id>.md` is a template.\n"})
        got = [(f["rule"], f["line"]) for f in rules(root)]
        self.assertEqual(got, [("D02", 3), ("D02", 3)])

    def test_d03_retired_document_is_not_linked_from_active_docs(self):
        retired = FM.format(status="retired", body="# Old\n\n[[02_术/TRADING_SYSTEM/00_DECISION_CONTRACT]]\n")
        root = self.use(**{"02_术/TRADING_SYSTEM/04_RUN_MODES.md": retired,
                           "AGENTS.md": "# AGENTS\n\n[[02_术/TRADING_SYSTEM/04_RUN_MODES]]\n"})
        self.assertEqual([(f["rule"], f["path"]) for f in rules(root)], [("D03", "AGENTS.md")])

    def test_d04_frontmatter_keys(self):
        partial = "---\ntitle: t\nstatus: active\n---\n# partial\n"
        root = self.use(**{"00_HOME/A.md": partial, "00_HOME/B.md": "# no frontmatter\n", "90_AUTOMATION/PROMPTS/INVESTMENT_X.md": "# none needed\n"})
        got = sorted((f["rule"], f["path"]) for f in rules(root))
        self.assertEqual(got, [("D04", "00_HOME/A.md"), ("D04", "00_HOME/B.md")])

    def test_d05_stale_index_must_be_retired(self):
        body = "# index\n\n" + "\n".join(f"[[90_AUTOMATION/PROMPTS/MISSING{i}]]" for i in range(3)) + "\n[[00_HOME/PATHS]]\n"
        active = FM.format(status="active", body=body)
        self.assertEqual([f["rule"] for f in rules(self.use(**{"90_AUTOMATION/PROMPTS/OLD_INDEX.md": active}))], ["D05"])
        self.assertEqual(rules(self.use(**{"90_AUTOMATION/PROMPTS/OLD_INDEX.md": FM.format(status="retired", body=body)})), [])

    def test_d06_context_budget(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\n" + ("x" * 17000) + "\n",
                           ".claude/agents/big.md": "---\nname: big\ndescription: d\ntools: [\"Read\"]\n---\n" + ("y" * 4000) + "\n"})
        self.assertEqual(sorted((f["rule"], f["path"]) for f in rules(root)), [("D06", ".claude/agents/big.md"), ("D06", "AGENTS.md")])

    def test_d07_claude_md_is_an_import_not_a_rulebook(self):
        root = self.use(**{"CLAUDE.md": "@AGENTS.md\n\n写入 canonical 文件前必须运行 Validator。\n"})
        d07 = [f for f in lint.lint(root) if f["rule"] == "D07" and f["severity"] == "WARN"]
        self.assertEqual([f["rule"] for f in d07], ["D07"])
        # the structural import contract stays ERROR; only restatement is WARN
        struct = [f for f in lint.lint(self.use(**{"CLAUDE.md": "# Claude\n\n@AGENTS.md\n"})) if f["rule"] == "D07" and f["severity"] == "ERROR"]
        self.assertEqual([f["message"] for f in struct], ["first line must be `@AGENTS.md`"])

    def test_d08_six_action_list_must_match_validator_enum(self):
        drift = "# AGENTS\n\n动作只用：不投入 / 继续观察 / 建立验证仓。\n"
        self.assertEqual([f["rule"] for f in rules(self.use(**{"AGENTS.md": drift}))], ["D08"])
        complete = "# AGENTS\n\n动作只用：" + " / ".join(sorted(lint.ALLOWED_ACTIONS)) + "。\n"
        self.assertEqual(rules(self.use(**{"AGENTS.md": complete})), [])

    def test_d10_section_references_point_at_existing_sections(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\n## 1. 写入\n\nSee `00_HOME/PATHS.md`.\n",
                           "CLAUDE.md": "@AGENTS.md\n\n详见 `AGENTS.md §9`；另见 `AGENTS.md §1`。\n"})
        self.assertEqual([(f["rule"], f["path"]) for f in rules(root)], [("D10", "CLAUDE.md")])

    def test_runtime_directory_is_a_legitimate_reference(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\n候选写入 `90_AUTOMATION/RUNTIME/STAGING/`。\n"})
        self.assertEqual(rules(root), [])

    def test_canonical_text_only_warns(self):
        root = self.use(**{"02_术/TRADING_SYSTEM/00_DECISION_CONTRACT.md": FM.format(status="active", body="# Contract\n\n[[00_HOME/MISSING]]\n")})
        findings = lint.lint(root)
        self.assertEqual([(f["rule"], f["severity"]) for f in findings], [("D02", "WARN")])
        self.assertEqual(self.main("--root", str(root))[0], 0)

    def test_cli_reports_errors_as_exit_code_and_json(self):
        root = self.use(**{"AGENTS.md": "# AGENTS\n\n[[00_HOME/NOPE]]\n"})
        code, out = self.main("--root", str(root), "--json")
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(out)["errors"], 1)
        self.assertEqual(self.main("--root", str(root), "--paths", "NOPE.md")[0], 2)


if __name__ == "__main__":
    unittest.main()
