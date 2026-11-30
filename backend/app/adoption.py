"""Attach this service's variables that no record holds to an account: publications made before records (D-059).

``python -m app.cli publications adopt --username NAME`` lists them and writes nothing; with ``--apply`` it gives
the account one record per variable (:meth:`app.records.RecordStore.adopt`), so the account's Publications page
lists them and the account can make new versions of them or retract them. The network is only read: nothing is
published. A variable counts as held when a record published any version of its chain.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

from .records import RecordStore
from .services import nanopub_network


@dataclass(frozen=True)
class Adoptable:
    """One current variable this service signed that no record holds."""

    nanopub_uri: str
    published_at: Optional[str]
    label: Optional[str]
    variable_uri: Optional[str]
    creator_orcid: Optional[str]
    turtle: str


def adoptable(store: RecordStore) -> List[Adoptable]:
    """The current variables signed with this service's key that no record holds, oldest first.

    A network that cannot be asked raises its :class:`app.services.nanopub_network.NetworkProblem`; signing that is
    not configured, a ``RuntimeError``.

    Args:
        store: The record store whose records count as holding a variable.
    """
    key = nanopub_network.service_public_key()
    current = nanopub_network.current_nanopubs_signed_with(key)
    members = nanopub_network.chain_members([uri for uri, _ in current])
    found: List[Adoptable] = []
    for uri, date in current:
        if store.owner_of(members.get(uri, [uri])):
            continue
        variable = nanopub_network.read_variable(uri)
        if variable.public_key != key:  # the signature, which the library checked, has the final say
            continue
        found.append(
            Adoptable(
                nanopub_uri=uri,
                published_at=variable.created or date or None,
                label=variable.label,
                variable_uri=variable.variable_uri,
                creator_orcid=variable.creator_orcid,
                turtle=variable.turtle(),
            )
        )
    return found
