"""stillgreen: Python launcher for the pw-audit Playwright test-integrity auditor.

The auditor itself is JavaScript (it drives your project's own Playwright install), so this
package ships a self-contained bundle and runs it with the Node.js found on your PATH.
"""

from __future__ import annotations

__all__ = ["__version__", "bundle_path", "find_node", "main"]

__version__ = "0.1.0"

from ._cli import bundle_path, find_node, main  # noqa: E402
