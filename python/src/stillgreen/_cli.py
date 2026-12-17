"""Locate Node.js and hand control to the bundled pw-audit CLI.

Exit codes are the auditor's own (0 clean, 1 confirmed dependency, 2 error, 3 incomplete);
launcher problems such as a missing or too-old Node.js exit with 2.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import List, Optional, Sequence, Tuple

MIN_NODE: Tuple[int, int] = (22, 12)
EXIT_ERROR = 2
EXIT_INCOMPLETE = 3


def bundle_path() -> Path:
    """Return the path of the bundled CLI entry point."""
    return Path(__file__).resolve().parent / "_bundle" / "dist" / "cli.mjs"


def find_node() -> Optional[str]:
    """Return the Node.js executable: $STILLGREEN_NODE if set, else ``node`` on PATH."""
    override = os.environ.get("STILLGREEN_NODE")
    if override:
        return override
    return shutil.which("node")


def _node_version(node: str) -> Optional[Tuple[int, int, int]]:
    try:
        result = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.match(r"v?(\d+)\.(\d+)\.(\d+)", result.stdout.strip())
    if not match:
        return None
    major, minor, patch = (int(part) for part in match.groups())
    return (major, minor, patch)


def _fail(message: str) -> int:
    sys.stderr.write(f"pw-audit: {message}\n")
    return EXIT_ERROR


def main(argv: Optional[Sequence[str]] = None) -> int:
    """Run pw-audit with ``argv`` (defaults to ``sys.argv[1:]``) and return its exit code."""
    args: List[str] = list(sys.argv[1:] if argv is None else argv)
    entry = bundle_path()
    if not entry.is_file():
        return _fail(f"the JavaScript bundle is missing ({entry}). Reinstall stillgreen, or run `npm run bundle:python` in a source checkout. [bundle-missing]")

    node = find_node()
    if node is None:
        return _fail("Node.js >= 22.12 is required but `node` was not found on PATH (or set STILLGREEN_NODE). [node-missing]")
    version = _node_version(node)
    if version is None:
        return _fail(f"could not run `{node} --version`. [node-missing]")
    if version[:2] < MIN_NODE:
        found = ".".join(str(part) for part in version)
        return _fail(f"Node.js >= {MIN_NODE[0]}.{MIN_NODE[1]} is required; found {found} at {node}. [node-too-old]")

    command = [node, str(entry), *args]
    if os.name == "posix" and argv is None:
        # Replace this process: signals and the exit status reach pw-audit and the shell untouched.
        sys.stdout.flush()
        sys.stderr.flush()
        os.execv(node, command)
    try:
        code = subprocess.run(command, check=False).returncode
    except KeyboardInterrupt:
        return EXIT_INCOMPLETE
    # A negative code means Node died from a signal; report it the way a shell would.
    return 128 - code if code < 0 else code
