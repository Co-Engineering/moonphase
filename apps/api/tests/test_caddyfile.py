"""What the proxy in front of everything does to responses.

There is no Caddy here to load the file, so this reads it. What is worth
pinning is that compression sits in the snippet every address imports: put on
one site block, the plain-HTTP port a laptop uses or the HTTPS one a phone
uses would quietly go without it.
"""

from __future__ import annotations

import re
from pathlib import Path

CADDYFILE = Path(__file__).resolve().parents[3] / "docker" / "Caddyfile"


def _snippet(text: str, name: str) -> str:
    """The body of a `(name) { ... }` snippet, by brace depth."""
    start = text.index(f"({name}) {{")
    depth = 0
    for index in range(start, len(text)):
        if text[index] == "{":
            depth += 1
        elif text[index] == "}":
            depth -= 1
            if depth == 0:
                return text[start:index]
    raise AssertionError(f"snippet {name} is not closed")


def test_every_address_compresses_responses_with_zstd_then_gzip() -> None:
    """A diff or a transcript page is text that shrinks several times over,
    which on a phone is data and seconds. Uncompressed was the default."""
    text = CADDYFILE.read_text()
    snippet = _snippet(text, "moonphase")
    lines = [line.split("#", 1)[0].strip() for line in snippet.splitlines()]

    assert "encode zstd gzip" in lines
    # Each address serves through the snippet, so each one gets it.
    assert len(re.findall(r"^\s*import moonphase\s*$", text, re.MULTILINE)) == 3
