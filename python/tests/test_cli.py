"""Tests for the Python launcher. They need Node.js >= 22.12 and the generated bundle."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import stillgreen
from stillgreen import _cli

ROOT = Path(__file__).resolve().parents[2]


def run(*args: str, env: "dict[str, str] | None" = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "stillgreen", *args],
        capture_output=True,
        text=True,
        env={**os.environ, **(env or {})},
        timeout=120,
        check=False,
    )


def test_version_matches_npm_package() -> None:
    npm_version = json.loads((ROOT / "package.json").read_text())["version"]
    assert stillgreen.__version__ == npm_version
    result = run("--version")
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == npm_version


def test_bundle_is_present_with_assets() -> None:
    bundle = _cli.bundle_path()
    root = bundle.parent.parent
    assert bundle.is_file()
    assert (root / "package.json").is_file()
    assert (root / "dist" / "reporter" / "pw-audit-reporter.cjs").is_file()
    assert (root / "schema" / "audit-summary.schema.json").is_file()
    assert (root / "schema" / "compare-summary.schema.json").is_file()
    assert (root / "integrations" / "agent-instructions.md").is_file()


def test_exit_code_two_passes_through_for_bad_arguments(tmp_path: Path) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "stillgreen", "audit", "does-not-exist.spec.ts"],
        capture_output=True, text=True, cwd=tmp_path, timeout=120, check=False,
    )
    assert result.returncode == 2
    assert "invalid-path" in result.stdout


def test_scan_finds_the_demo_patch() -> None:
    demo = ROOT / "examples" / "checkout-demo"
    result = subprocess.run(
        [sys.executable, "-m", "stillgreen", "scan", "tests/dropdown.spec.ts", "--json"],
        capture_output=True, text=True, cwd=demo, timeout=120, check=False,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    candidates = [c for f in payload["files"] for c in f["candidates"]]
    assert [c["location"]["line"] for c in candidates] == [14]


def test_missing_node_is_a_clear_error() -> None:
    result = run("--version", env={"STILLGREEN_NODE": "/nonexistent/node"})
    assert result.returncode == 2
    assert "node-missing" in result.stderr


def test_old_node_is_rejected(tmp_path: Path) -> None:
    fake = tmp_path / "node"
    fake.write_text("#!/bin/sh\necho v18.19.0\n")
    fake.chmod(0o755)
    result = run("--version", env={"STILLGREEN_NODE": str(fake)})
    assert result.returncode == 2
    assert "node-too-old" in result.stderr


@pytest.mark.parametrize("argv", [["--help"]])
def test_main_in_process_returns_code(argv: "list[str]") -> None:
    assert _cli.main(argv) == 0


def _git(cwd: Path, *args: str) -> None:
    env = {**os.environ, "GIT_AUTHOR_NAME": "fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
           "GIT_COMMITTER_NAME": "fixture", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
    subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True)


def test_compare_forwards_arguments_json_and_exit_codes(tmp_path: Path) -> None:
    spec = tmp_path / "tests" / "total.spec.ts"
    spec.parent.mkdir()
    body = "import { test, expect } from '@playwright/test';\n\ntest('total', async ({ page }) => {\n  await expect(page.getByRole('row')).toHaveCount(3);\n});\n"
    spec.write_text(body)
    _git(tmp_path, "init", "-q", "-b", "main")
    _git(tmp_path, "add", "-A")
    _git(tmp_path, "commit", "-q", "-m", "base")
    spec.write_text(body.replace("toHaveCount(3)", "not.toHaveCount(0)"))

    def compare(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-m", "stillgreen", "compare", "tests", *args],
                              capture_output=True, text=True, cwd=tmp_path, timeout=120, check=False)

    relaxed = compare("--base", "HEAD", "--static", "--json")
    assert relaxed.returncode == 0, relaxed.stderr
    payload = json.loads(relaxed.stdout)
    assert payload["command"] == "compare" and payload["staticOnly"] is True
    assert [f["rule"] for f in payload["findings"]] == ["bound-relaxed"]
    assert compare("--base", "HEAD", "--static", "--strict", "--json").returncode == 1
    missing = compare("--static")
    assert missing.returncode == 2
    assert "missing-base" in missing.stderr + missing.stdout
