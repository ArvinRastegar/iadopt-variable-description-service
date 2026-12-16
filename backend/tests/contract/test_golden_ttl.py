"""Golden tests for the deterministic transforms: RDF/TTL generation + validation.

These pin the byte-for-byte output of ``json_to_ttl_repo_style`` and the result
of ``get_schema_validation_errors`` / ``_get_constraint_semantic_validation_errors``
for a small set of representative inputs. They are the regression net for
changes to rdf_ttl.py and validation.py.

Determinism: ``json_to_ttl_repo_style`` reads the wall clock for ``dct:created``
(see ``make_created_literal``). It is frozen here so the output is reproducible.
Generated Turtle carries no creator ORCID.

Run inside the backend container:

    docker compose exec -T -w /app -e PYTHONPATH=/app backend \
        python -m pytest tests/contract/test_golden_ttl.py -q
"""

from __future__ import annotations

import datetime as _dt
import pathlib

import pytest

import app.services.rdf_ttl as rdf_ttl  # type: ignore[import-not-found]
import app.services.validation as validation  # type: ignore[import-not-found]

from conftest import GOLDEN_DIR, load_json

FROZEN_NOW = _dt.datetime(2026, 1, 2, 3, 4, 5, 123456, tzinfo=_dt.timezone.utc)

GOLDEN_CASES = ["simple_air_temperature", "asymmetric_soil_moisture"]


@pytest.fixture(autouse=True)
def freeze_nondeterminism(monkeypatch):
    """Freeze the clock so TTL generation is byte-reproducible.

    The clock lives in app.services.rdf_ttl; patch it where it is used.
    """
    import app.services.rdf_ttl as rdf_ttl

    monkeypatch.setattr(
        rdf_ttl,
        "datetime",
        type("dt", (), {"now": staticmethod(lambda tz=None: FROZEN_NOW), "timezone": _dt.timezone}),
    )


@pytest.mark.parametrize("case", GOLDEN_CASES)
def test_ttl_matches_golden(case: str):
    """The generated TTL must match the saved golden byte-for-byte."""
    pred = load_json(GOLDEN_DIR / f"{case}.input.json")
    expected_ttl = (GOLDEN_DIR / f"{case}.expected.ttl").read_text(encoding="utf-8")

    ttl = rdf_ttl.json_to_ttl_repo_style(pred)

    assert ttl == expected_ttl


@pytest.mark.parametrize("case", GOLDEN_CASES)
def test_ttl_is_deterministic(case: str):
    """Regenerating with a frozen clock yields identical output."""
    pred = load_json(GOLDEN_DIR / f"{case}.input.json")
    first = rdf_ttl.json_to_ttl_repo_style(pred)
    second = rdf_ttl.json_to_ttl_repo_style(pred)
    assert first == second


@pytest.mark.parametrize("case", GOLDEN_CASES)
def test_validation_matches_golden(case: str):
    """Schema + semantic validation result must match the saved golden."""
    pred = load_json(GOLDEN_DIR / f"{case}.input.json")
    expected = load_json(GOLDEN_DIR / f"{case}.validation.json")

    errors = validation.get_schema_validation_errors(pred, label_for_logs=pred.get("label"))
    errors = errors + validation.get_constraint_semantic_validation_errors(pred)

    assert (len(errors) == 0) == expected["schema_valid"]
    assert errors == expected["validation_errors"]
