"""Result file shapes. Exported as JSON Schema to /contracts so Node can generate matching types.

All positions are PDF points on the page, origin top-left, y down: bboxPt = [x0, y0, x1, y1].
Feet come only from a viewport's scale.ftPerPt.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

# Matches the item kinds the web app draws in its 2D/3D views, plus "other".
Kind = Literal[
    "troffer", "receptacle", "gfci", "switch", "exit", "panel", "breaker", "junction",
    "pullbox", "fitting", "splice", "groundrod", "lightningrod", "conduit", "wire", "mc",
    "groundring", "groundwire", "other",
]
Category = Literal["Conduit & Fittings", "Wire", "Devices", "Equipment", "Grounding", "Other"]
SheetType = Literal[
    "legend", "lighting_plan", "power_plan", "plan", "enlarged_plan", "one_line",
    "panel_schedule", "details", "site", "cover", "diagram", "schedule", "notes", "other",
]
BBox = list[float]  # [x0, y0, x1, y1]


class ScaleInfo(BaseModel):
    text: Optional[str] = None
    ftPerPt: Optional[float] = None
    nts: bool = False
    method: Literal["sheet_text", "manual", "none"] = "none"
    confidence: float = 0.0


class Viewport(BaseModel):
    id: str
    title: Optional[str] = None
    kind: Literal["plan", "demo", "enlarged"] = "plan"
    bboxPt: BBox
    scale: ScaleInfo


class Sheet(BaseModel):
    page: int = Field(description="1-based page number")
    sheetNumber: Optional[str] = None
    title: Optional[str] = None
    discipline: Optional[str] = None
    type: SheetType = "other"
    source: Literal["vector", "raster", "mixed", "no_text"]
    sizePt: list[float]
    imageKey: Optional[str] = None
    imageDpi: Optional[int] = None
    viewports: list[Viewport] = []
    counted: bool = Field(False, description="True when symbols were counted on this sheet")


class LegendSymbol(BaseModel):
    symbolId: str
    page: int
    bboxPt: BBox
    text: str
    kind: Kind
    category: Category
    unit: str = "EA"
    commodityHint: Optional[str] = None
    mappedBy: Literal["rules", "llm", "none"]
    imageKey: Optional[str] = None


class Item(BaseModel):
    id: str
    name: str = Field(description="Legend description, or 'Selected symbol' for click-to-find")
    kind: Kind
    category: Category
    unit: str = "EA"
    symbolId: Optional[str] = None
    page: int
    viewportId: Optional[str] = None
    sheetType: SheetType
    bboxPt: BBox
    rotationDeg: int = 0
    tags: dict[str, str] = {}
    confidence: float
    score: float = Field(description="Raw image match score, 0..1")
    method: Literal["legend_match", "text_match", "tag_count", "example_match", "plan_look"] = Field(
        description="plan_look: pointed out by the AI reading the plan, at a spot the shape matcher found nothing")
    excluded: Optional[Literal["demo_plan", "enlarged_plan", "counted_by_tag", "too_many_matches", "outside_plan"]] = Field(
        None, description="Set when the item is shown in review but left out of totals, and why")


class Run(BaseModel):
    id: str
    kind: Kind
    page: int
    viewportId: Optional[str] = None
    pathPt: list[list[float]]
    drawnFt: float
    lengthFt: float
    confidence: float
    method: Literal["manual_trace", "vector_trace"]


class PanelCircuit(BaseModel):
    ckt: int
    desc: str
    amps: Optional[int] = None
    poles: int = 1
    va: Optional[int] = None
    phase: Optional[str] = None


class PanelSchedule(BaseModel):
    panel: str
    page: int
    voltage: Optional[str] = None
    circuits: list[PanelCircuit]


class FixtureInfo(BaseModel):
    """A light fixture type as the drawings' fixture schedule gives it. Empty fields were not on the drawings."""
    tag: str
    description: str = ""
    manufacturer: Optional[str] = None
    model: Optional[str] = None
    page: Optional[int] = Field(None, description="Sheet the schedule is on")


class Line(BaseModel):
    """One takeoff line, the same shape as the app's Detection: what the review list shows."""
    symbolId: Optional[str]
    name: str
    kind: Kind
    category: Category
    unit: str = "EA"
    aiQty: int
    pages: list[int]
    confidence: float
    excludedQty: int = Field(0, description="Found but left out of aiQty: on demolition or enlarged plans, or counted another way")
    commodityHint: Optional[str] = Field(None, description="Short purchasable description to match against the price list, when known")
    fixture: Optional[FixtureInfo] = Field(None, description="Fixture type, maker and catalog number from the fixture schedule, for light fixture lines")


class Warning(BaseModel):
    code: str
    page: Optional[int] = None
    message: str


class Stats(BaseModel):
    ms: int
    pages: int
    llmCalls: int = 0
    llmInputTokens: int = 0
    llmOutputTokens: int = 0


class AnalyzeResult(BaseModel):
    kind: Literal["analyze"] = "analyze"
    jobId: str
    takeoffId: str
    modelVersion: str
    createdAt: str
    sheets: list[Sheet]
    legend: list[LegendSymbol]
    items: list[Item]
    runs: list[Run] = []
    panelSchedules: list[PanelSchedule] = []
    lines: list[Line]
    warnings: list[Warning] = []
    stats: Stats


class Example(BaseModel):
    page: int
    bboxPt: BBox
    imageKey: Optional[str] = None


class FindSimilarResult(BaseModel):
    kind: Literal["find_similar"] = "find_similar"
    jobId: str
    takeoffId: str
    modelVersion: str
    createdAt: str
    example: Example
    items: list[Item]
    lines: list[Line]
    warnings: list[Warning] = []
    stats: Stats


class MeasureRequest(BaseModel):
    pdfKey: str
    bucket: Optional[str] = None
    page: int
    pointsPt: list[list[float]] = Field(min_length=2)
    ftPerPt: float = Field(gt=0)
    snap: bool = True
    snapTolPt: float = 6.0
    extraFt: float = Field(0.0, description="Drops, makeup, etc., added after the drawn length")
    wastePct: float = 0.0


class MeasureResponse(BaseModel):
    drawnFt: float
    lengthFt: float
    snappedPt: list[list[float]]
    snappedCount: int
