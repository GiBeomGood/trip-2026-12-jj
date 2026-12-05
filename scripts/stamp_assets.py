"""Stamp local CSS/JS references in docs/index.html with a content hash.

GitHub Pages serves files with a 10-minute cache, so phones keep running stale
CSS/JS after a push. A `?v=<hash>` that changes with the file's content forces
a fresh download only when the file actually changed.

Run before committing changes to docs/css or docs/js:
    uv run python scripts/stamp_assets.py
"""

import hashlib
import re
from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "docs"
INDEX = DOCS / "index.html"
# Matches href="css/x.css" / src="js/x.js", with or without an existing ?v=.
ASSET_RE = re.compile(r'((?:href|src)=")((?:css|js)/[^"?]+)(?:\?v=[0-9a-f]+)?(")')


def stamp(match: re.Match[str]) -> str:
    prefix, rel, suffix = match.groups()
    digest = hashlib.sha256((DOCS / rel).read_bytes()).hexdigest()[:10]
    return f"{prefix}{rel}?v={digest}{suffix}"


def main() -> None:
    html = INDEX.read_text(encoding="utf-8")
    stamped = ASSET_RE.sub(stamp, html)
    if stamped != html:
        INDEX.write_text(stamped, encoding="utf-8")
    for line in stamped.splitlines():
        if "?v=" in line:
            print(line.strip())


if __name__ == "__main__":
    main()
