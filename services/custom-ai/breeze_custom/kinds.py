"""Maps a legend description to a Breeze item kind and category with keyword rules."""
from __future__ import annotations

import re
from typing import Optional

# Checked in order; the first hit wins.
RULES: list[tuple[re.Pattern, str, str]] = [
    (re.compile(r"\bGFCI\b|\bGFI\b|GROUND[- ]FAULT"), "gfci", "Devices"),
    (re.compile(r"\bEXIT\b"), "exit", "Devices"),
    # Light fixture descriptions name lumens, wattage and housing; check them before words like PANEL or SENSOR
    # that also appear in them ("2X4 LED PANEL LIGHT", "HIGH BAY W/ MOTION SENSOR").
    (re.compile(r"\bLUMENS?\b|\bTROFFER\b|\bLUMINAIRES?\b|WALL ?PACK|\bDOWNLIGHT\b|\b[12] ?X ?[248]\b.*\bLED\b|\bLED\b.*\b(PANEL|FIXTURE|LIGHT)\b"), "troffer", "Devices"),
    (re.compile(r"\bPANEL(BOARD)?\b|\bSWITCHBOARD\b|\bSWITCHGEAR\b|\bTRANSFORMER\b|\bDISCONNECT\b|SAFETY SWITCH|TRANSFER SWITCH|\bMCC\b|\bMETER\b"), "panel", "Equipment"),
    (re.compile(r"\bBREAKER\b"), "breaker", "Equipment"),
    (re.compile(r"\bRECEPTACLE\b|\bOUTLET\b|\bDUPLEX\b|\bQUAD(RUPLEX)?\b|\bFOURPLEX\b|\bSIMPLEX\b|\bFLOOR BOX\b|\bPOKE[- ]THRU\b"), "receptacle", "Devices"),
    (re.compile(r"\bEXIT\b"), "exit", "Devices"),
    (re.compile(r"\bSWITCH\b|\bDIMMER\b|OCCUPANCY|VACANCY|\bSENSOR\b|\bTIMER\b"), "switch", "Devices"),
    (re.compile(r"\bTROFFER\b|\bFIXTURE\b|\bLUMINAIRE\b|\bLIGHT\b|\bDOWNLIGHT\b|\bSTRIP\b|WALL ?PACK|\bEMERGENCY\b|\bPOLE\b|\bLED\b|\bLAMP\b|\bSCONCE\b|\bPENDANT\b"), "troffer", "Devices"),
    (re.compile(r"PULL ?BOX|\bHANDHOLE\b"), "pullbox", "Conduit & Fittings"),
    (re.compile(r"JUNCTION|J-?BOX\b"), "junction", "Conduit & Fittings"),
    (re.compile(r"GROUND(ING)? ROD"), "groundrod", "Grounding"),
    (re.compile(r"LIGHTNING|AIR TERMINAL"), "lightningrod", "Grounding"),
    (re.compile(r"GROUND(ING)? (RING|LOOP)|COUNTERPOISE"), "groundring", "Grounding"),
    (re.compile(r"\bGROUND(ING)?\b"), "groundwire", "Grounding"),
    (re.compile(r"HOME ?RUN|\bCONDUIT\b|\bRACEWAY\b"), "conduit", "Conduit & Fittings"),
    (re.compile(r"\bMC CABLE\b|\bMC\b"), "mc", "Wire"),
    (re.compile(r"\bWIR(E|ING)\b|\bCONDUCTORS?\b|\bCABLE\b"), "wire", "Wire"),
]


def kind_for(description: str) -> Optional[tuple[str, str]]:
    text = description.upper()
    for rx, kind, category in RULES:
        if rx.search(text):
            return kind, category
    return None
