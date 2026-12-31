"""Maps a legend description to a Breeze item kind and category with keyword rules."""
from __future__ import annotations

import re
from typing import Optional

# Checked in order; the first hit wins.
RULES: list[tuple[re.Pattern, str, str]] = [
    # Low-voltage devices whose names borrow words from power items (exit, light, switch)
    (re.compile(r"REQUEST TO EXIT|NURSE CALL|CODE BLUE|DOME LIGHT|SUPERVISORY SWITCH|PRESSURE SWITCH|FLOW SWITCH|TAMPER SWITCH"), "other", "Other"),
    # Fire alarm devices (horn and signal light, strobe) are the fire alarm contractor's, not light fixtures
    (re.compile(r"FIRE ALARM|\bHORN\b|\bSTROBE\b|ANNUNCIAT|REMOTE TEST STATION|PULL STATION|FIRE ?FIGHTER"), "other", "Other"),
    # Home runs mention the panel they go to, so they must win over the panel rule.
    (re.compile(r"HOME ?RUN"), "conduit", "Conduit & Fittings"),
    # Security and technology devices: the electrician sets the box and conduit, so each one is counted.
    # Their rows end with how the box is piped ("1-GANG BOX WITH 0.75\" CONDUIT"), which is not a run.
    (re.compile(r"\b(CARD|BIOMETRIC|PROXIMITY) READER\b|\bCAMERA\b|\bKEYPAD\b|\bINTERCOM\b|MOTION DETECTOR|DOOR STATION"
                r"|PUSH ?BUTTON|\bPANIC\b|\bDURESS\b|\bKEY ?SWITCH|WATCH TOUR|\bMICROPHONE\b|MONITOR OUTLET"
                r"|SECURITY SYSTEM WIRING OUTLET|WIRELESS ACCESS POINT|\bWAP\b"), "other", "Devices"),
    # Data and phone outlets: the electrician sets the box, plate and pull string, so they are counted (kind "other")
    (re.compile(r"^(?!.*(RECEPTACLE|DUPLEX|QUAD|FLOOR BOX|POKE|\bPANEL|\bREFER\b|\bSEE\b|COORDINATE|BY OTHERS|\bCIVIL\b|N\.?I\.?C\b)).*(\bDATA\b|\bTELEPHONE\b|\bVOICE\b|\bTEL(/| ?/ ?)DATA\b|\bCATV\b|\bTV OUTLET\b|COMMUNICATIONS? OUTLET|INFORMATION OUTLET)"), "other", "Devices"),
    # Hardwired smoke and CO detectors (homes): the electrician sets the box and wires them
    (re.compile(r"^\W*(SMOKE|CARBON MONOXIDE|CO)\b[\w/ ]{0,30}\bDETECTOR\b"), "other", "Devices"),
    (re.compile(r"\bGFCI\b|\bGFI\b|GROUND[- ]FAULT"), "gfci", "Devices"),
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
    (re.compile(r"\bCONDUIT\b|\bRACEWAY\b"), "conduit", "Conduit & Fittings"),
    (re.compile(r"\bMC CABLE\b|\bMC\b"), "mc", "Wire"),
    (re.compile(r"\bWIRE\b|\bCONDUCTOR\b|\bCABLE\b"), "wire", "Wire"),
]


# What a row names first is the item; later words say how it is installed ("JUNCTION BOX SINGLE GANG ...,
# 3/4" CONDUIT EXTENDED TO ABOVE CEILING" is a junction box, not conduit).
HEAD_RULES: list[tuple[re.Pattern, str, str]] = [
    (re.compile(r"^\W*([\w\"./-]+\s+){0,3}(CONDUIT|RACEWAY|HOME ?RUN)\b"), "conduit", "Conduit & Fittings"),
    (re.compile(r"^(?!.*(DISCONNECT|SWITCH|PANEL))\W*(JUNCTION BOX|J-?BOX\b)"), "junction", "Conduit & Fittings"),
    (re.compile(r"^\W*(PULL ?BOX|HANDHOLE)"), "pullbox", "Conduit & Fittings"),
    (re.compile(r"^\W*(DUPLEX |SINGLE |DOUBLE )?(TELEPHONE|VOICE|DATA|TEL)\b[\w/ ]{0,30}\bOUTLET\b"), "other", "Devices"),
]


def kind_for(description: str) -> Optional[tuple[str, str]]:
    text = description.upper()
    head = re.split(r" - |,|\.\s", text, maxsplit=1)[0][:80]
    for rx, kind, category in HEAD_RULES:
        if rx.search(head):
            return kind, category
    for rx, kind, category in RULES:
        if rx.search(text):
            return kind, category
    return None
