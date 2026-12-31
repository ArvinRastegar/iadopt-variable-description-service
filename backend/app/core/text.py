"""Dependency-free text normalization helpers shared across services.

These helpers are the most cross-cutting in the codebase: they are used by the
ORCID, nanopub, RDF/TTL, and validation services. Keeping them in this leaf
module (which imports nothing from the app) is what prevents those services from
forming an import cycle.
"""

from __future__ import annotations

import json
import re
import unicodedata
from typing import Optional


def ttl_quote(text: Optional[str]) -> str:
    """Escape arbitrary text once so labels/comments/definitions stay valid Turtle.

    Args:
        text: Raw text to embed as a Turtle literal (``None`` treated as empty).

    Returns:
        A JSON-quoted string usable directly as a Turtle literal.
    """
    return json.dumps((text or "").strip(), ensure_ascii=False)


def normalize_text(text: Optional[str]) -> str:
    """Collapse repeated whitespace so generated labels read naturally.

    Args:
        text: Raw text (``None`` treated as empty).

    Returns:
        The trimmed text with internal whitespace runs collapsed to single spaces.
    """
    return re.sub(r"\s+", " ", (text or "").strip())


_UNSEEN = re.compile(
    r"[\x00-\x1f\x7f-\x9f\xad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f"
    r"\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff]"
)
"""One character nobody sees: Unicode's ``Default_Ignorable_Code_Point``, the control and annotation characters, and
the blank braille pattern."""


def without_unseen(text: Optional[str], keep: str = "") -> str:
    """Drop the characters nobody sees from a name, save those to keep, and collapse its whitespace."""
    return normalize_text("".join(c for c in normalize_text(text) if c in keep or not _UNSEEN.match(c)))


def name_key(text: Optional[str]) -> str:
    """What two names have in common when a reader cannot tell them apart.

    Args:
        text: Raw name.

    Returns:
        The name without the characters nobody sees, with its spaces, letter case, width variants and hyphens evened
        out. Letters of different alphabets stay different.
    """
    return normalize_text(unicodedata.normalize("NFKC", without_unseen(text))).replace("\u2010", "-").casefold()


def lookup_key(text: Optional[str]) -> str:
    """Normalize a label so constraints can resolve targets by human-readable name.

    Args:
        text: Raw label text.

    Returns:
        The normalized, lower-cased lookup key.
    """
    return normalize_text(text).lower()
