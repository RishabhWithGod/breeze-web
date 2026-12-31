"""Decide whether a legend entry is electrical. Categories stay open strings."""

from __future__ import annotations

# Checked before electrical hints so "fire hydrant" is not treated as fire-alarm equipment.
_NON_ELECTRICAL_HINTS = (
    "manhole",
    "catch basin",
    "yard drain",
    "hydrant",
    "water valve",
    "water line",
    "fence",
    "deciduous",
    "tree",
    "asphalt",
    "concrete",
    "stormwater",
    "storm water",
    "drainage",
    "sanitary",
    "plumbing",
    "landscap",
    "civil",
)

_ELECTRICAL_HINTS = (
    "electric",
    "electrical",
    "light pole",
    "ground light",
    "pull box",
    "cable box",
    "guy wire",
    "utility pole",
    "conduit",
    "receptacle",
    "outlet",
    "gfci",
    "gfi",
    "duplex",
    "panel",
    "lighting",
    "junction",
    "cable tray",
    "circuit",
    "fixture",
    "luminaire",
    "switch",
    "switches",
    "dimmer",
    "three-way",
    "grounding",
    "earthing",
    "fire alarm",
    "power",
)


def is_electrical_legend_entry(label: str, category: str | None = None) -> bool:
    """Return whether this legend row should enter the reusable electrical knowledge base."""
    text = " ".join(part for part in (label, category) if part).casefold()
    if any(hint in text for hint in _NON_ELECTRICAL_HINTS):
        return False
    return any(hint in text for hint in _ELECTRICAL_HINTS)
