"""Stage 6 — BOQ + estimate generation.

Turns counted symbols, circuits, wire sizes and equipment into a bill of
quantities with quantity / unit / unit-price / subtotal, then rolls up to an
estimate (subtotal -> tax -> grand total).

Unit prices live in a small editable price book. Unknown items fall back to a
default price and raise a warning so nothing is silently dropped.
"""
from __future__ import annotations

from app.config import get_settings
from app.models.schemas import (
    BoqLine,
    Circuit,
    EquipmentItem,
    Estimate,
    SymbolDetection,
    WireSize,
)

# name fragment -> (canonical material, unit, unit price USD)
# More specific fragments must precede generic ones ("gfci" before "outlet",
# "duplex outlet" before "outlet") because _match_price returns the first hit.
PRICE_BOOK: dict[str, tuple[str, str, float]] = {
    "gfci": ("GFCI Receptacle", "ea", 28.0),
    "duplex outlet": ("Duplex Receptacle", "ea", 18.0),
    "duplex receptacle": ("Duplex Receptacle", "ea", 18.0),
    "receptacle": ("Receptacle Outlet", "ea", 15.0),
    "outlet": ("Receptacle Outlet", "ea", 15.0),
    "switch": ("Wall Switch", "ea", 12.0),
    "light fixture": ("Light Fixture", "ea", 65.0),
    "fixture": ("Light Fixture", "ea", 65.0),
    "panel": ("Panelboard", "ea", 850.0),
    "junction box": ("Junction Box", "ea", 9.0),
    "smoke detector": ("Smoke Detector", "ea", 45.0),
    "device": ("Wiring Device", "ea", 14.0),
    "triangular device": ("Special Device", "ea", 22.0),
}

WIRE_PRICE: dict[str, float] = {
    "#14 AWG": 0.35,
    "#12 AWG": 0.45,
    "#10 AWG": 0.70,
    "#8 AWG": 1.15,
    "#6 AWG": 1.80,
    "1/0": 3.20,
    "2/0": 4.00,
    "3/0": 5.10,
    "4/0": 6.40,
}
DEFAULT_WIRE_PRICE = 1.0
DEFAULT_ITEM_PRICE = 20.0
CIRCUIT_LABOR = 85.0  # per circuit terminate/test allowance
EQUIPMENT_DEFAULT = 250.0
WIRE_RUN_FEET = 50.0  # assumed run length when only a callout is known


def _match_price(name: str) -> tuple[str, str, float]:
    low = name.lower()
    for frag, spec in PRICE_BOOK.items():
        if frag in low:
            return spec
    return (name.title(), "ea", DEFAULT_ITEM_PRICE)


def build_boq(
    symbol_counts: dict[str, int],
    wire_sizes: list[WireSize],
    circuits: list[Circuit],
    equipment: list[EquipmentItem],
) -> tuple[list[BoqLine], list[str]]:
    lines: list[BoqLine] = []
    warnings: list[str] = []

    # --- devices / fixtures from symbol counts ---
    aggregated: dict[str, tuple[str, float, float]] = {}
    for name, count in symbol_counts.items():
        if count <= 0:
            continue
        mat, unit, price = _match_price(name)
        if mat not in aggregated:
            aggregated[mat] = (unit, price, 0.0)
        u, p, q = aggregated[mat]
        aggregated[mat] = (u, p, q + count)
    for mat, (unit, price, qty) in sorted(aggregated.items()):
        lines.append(
            BoqLine(
                item=mat,
                description="From drawing symbol count",
                quantity=qty,
                unit=unit,
                unit_price=price,
                subtotal=round(qty * price, 2),
            )
        )

    # --- wire ---
    for w in wire_sizes:
        price = WIRE_PRICE.get(w.size, DEFAULT_WIRE_PRICE)
        if w.size not in WIRE_PRICE:
            warnings.append(f"No catalog price for wire {w.size}; used default.")
        qty = round(w.count * WIRE_RUN_FEET, 1)
        lines.append(
            BoqLine(
                item=f"Conductor {w.size}",
                description=f"Estimated run (page {w.page})",
                quantity=qty,
                unit="ft",
                unit_price=price,
                subtotal=round(qty * price, 2),
            )
        )

    # --- circuits (labor/terminations) ---
    if circuits:
        qty = float(len(circuits))
        lines.append(
            BoqLine(
                item="Circuit Termination & Test",
                description=f"{len(circuits)} circuits identified",
                quantity=qty,
                unit="ea",
                unit_price=CIRCUIT_LABOR,
                subtotal=round(qty * CIRCUIT_LABOR, 2),
            )
        )

    # --- equipment ---
    eq_agg: dict[str, int] = {}
    for e in equipment:
        key = e.description or e.tag or "Equipment"
        eq_agg[key] = eq_agg.get(key, 0) + max(1, e.quantity)
    for desc, qty in eq_agg.items():
        lines.append(
            BoqLine(
                item=desc[:60],
                description="Equipment schedule item",
                quantity=float(qty),
                unit="ea",
                unit_price=EQUIPMENT_DEFAULT,
                subtotal=round(qty * EQUIPMENT_DEFAULT, 2),
            )
        )
        warnings.append(f"Equipment '{desc[:40]}' priced at default allowance.")

    return lines, warnings


def build_estimate(boq: list[BoqLine]) -> Estimate:
    settings = get_settings()
    subtotal = round(sum(line.subtotal for line in boq), 2)
    tax = round(subtotal * settings.tax_rate, 2)
    return Estimate(
        subtotal=subtotal,
        tax_rate=settings.tax_rate,
        tax=tax,
        grand_total=round(subtotal + tax, 2),
        currency="USD",
        line_count=len(boq),
    )


def count_symbols(symbols: list[SymbolDetection]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for s in symbols:
        counts[s.name] = counts.get(s.name, 0) + 1
    return dict(sorted(counts.items(), key=lambda kv: kv[1], reverse=True))
