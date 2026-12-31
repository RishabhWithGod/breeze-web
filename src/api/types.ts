// Domain types shared by the UI and the API layer. A real backend should return these shapes.

export type ID = string;
export type ISODate = string; // YYYY-MM-DD
export type ISODateTime = string;

export type PlanKey = 'basic' | 'growth' | 'platinum';
export type BillingCycle = 'monthly' | 'annual';
export type Role = 'Owner' | 'Admin' | 'Project Manager' | 'Estimator' | 'Foreman' | 'Journeyman' | 'Apprentice';

export interface User {
  id: ID;
  name: string;
  email: string;
  title: string;
}

export interface Company {
  id: ID;
  name: string;
  phone: string;
  email: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  licenseNo: string;
  defaultLaborRate: number;
  defaultMarkupPct: number;
  defaultTaxPct: number;
  /** Field-role permission changes an owner or admin made, by role then permission key (FIELD_ACCESS in calc.ts). Only cells that differ from the default are kept. */
  permissions?: PermissionOverrides;
}

export type PermissionOverrides = Partial<Record<'Foreman' | 'Journeyman' | 'Apprentice', Partial<Record<string, boolean>>>>;

export interface Subscription {
  plan: PlanKey;
  seats: number;
  /** Mix-and-match signup: seats split across tiers. Present only when more than one tier is in use. */
  planSeats?: Partial<Record<PlanKey, number>>;
  cycle: BillingCycle;
  status: 'active' | 'trialing' | 'canceled';
  startedAt: ISODate;
  trialEndsAt?: ISODate; // set while trialing; a card is added before it ends
  renewsAt: ISODate;
  cardLast4: string;
  cardBrand: string;
  confirmation: string;
  /** A Stripe renewal charge failed; the subscription still works, but the card needs updating. */
  pastDue?: boolean;
}

export interface Receipt {
  id: ID;
  number: string;
  date: ISODate;
  description: string;
  amount: number;
  cardLast4: string;
}

export interface Account {
  user: User;
  company: Company;
  subscription: Subscription;
  receipts: Receipt[];
  termsAcceptedAt: ISODateTime;
  termsSigner: string;
  /** When the first-run setup steps were finished or skipped. null: not yet, so an owner or admin sees them. */
  onboardedAt?: string | null;
}

export interface Member {
  id: ID;
  name: string;
  email: string;
  phone: string;
  role: Role;
  teamId: ID | null;
  hourlyCost: number;
  status: 'Active' | 'Invited';
  invitedAt: ISODate;
}

export interface Team {
  id: ID;
  name: string;
}

export interface Commodity {
  id: ID;
  category: string;
  name: string;
  unit: string;
  unitCost: number;
  laborHours: number; // install labor hours per unit
  sku?: string;
}

export interface Client {
  id: ID;
  name: string;
  contactName: string;
  email: string;
  phone: string;
  address: string;
  laborRate: number;
  notes: string;
  createdAt: ISODate;
}

export type ProjectStatus = 'Bidding' | 'Active' | 'Completed' | 'On Hold';
export interface Project {
  id: ID;
  clientId: ID;
  name: string;
  address: string;
  startDate: ISODate;
  endDate: ISODate;
  memberIds: ID[];
  status: ProjectStatus;
  description: string;
  createdAt: ISODate;
}

export type DetectionCategory = 'Conduit & Fittings' | 'Wire' | 'Devices' | 'Equipment' | 'Grounding' | 'Other';
export interface Detection {
  id: ID;
  name: string;
  category: DetectionCategory;
  qty: number;
  aiQty: number;
  unit: string;
  confidence: number; // 0..1
  pages: number[];
  status: 'pending' | 'approved' | 'rejected';
  commodityId: ID | null;
  color: string;
  /** Links an AI line to its marks on the drawing: `${symbolId}|${name as the AI wrote it}`. Kept when the line is renamed. */
  aiKey?: string;
  kind?: string;
  /** For a light fixture line: the type as the drawings' fixture schedule lists it. A missing field was not on the drawings. */
  fixture?: FixtureSpec;
}
export interface FixtureSpec { tag: string; description?: string; manufacturer?: string; model?: string; page?: number }

/** One AI run on a takeoff, newest first from the jobs list. Errors are the AI service's plain-language input errors only. */
export interface AiJobInfo {
  id: ID; kind: 'analyze' | 'find_similar'; status: 'waiting_file' | 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  progress: number; stage: string | null; created_at: ISODateTime;
}

export type TakeoffStatus = 'Uploaded' | 'Analyzing' | 'Ready for review' | 'Approved';
export interface Takeoff {
  id: ID;
  projectId: ID;
  fileName: string;
  fileSizeMb: number;
  pages: number;
  status: TakeoffStatus;
  progress: number; // 0..100 while analyzing
  detections: Detection[];
  uploadedAt: ISODateTime;
  approvedAt?: ISODateTime;
  estimateId?: ID;
  measures?: Measure[]; // manual counts and lengths taken on the PDF
  scales?: Record<number, number>; // page number -> PDF points per foot
  hasFile?: boolean; // the PDF is stored on this device
  aiNotices?: string[]; // plain-language notes when the drawing was hard to read (scanned, no legend); service problems are emailed to the operator instead
  building?: BuildingData; // Building view: floors, ceiling heights and pinned notes
  /** Red markups drawn on the sheets: revision clouds, lines and text, for questions and corrections. They never change quantities. */
  redlines?: Redline[];
  /** The electrical chain: gear, panels, circuits, which device is on which circuit, wire settings and the approved wire and conduit. */
  electrical?: ElectricalData;
  /** Every change to the review: AI results arriving, approvals, edits and their reasons. Newest last. */
  history?: TakeoffEvent[];
  /** The takeoff this one revises (an addendum or a new drawing set), and its revision label. */
  revisionOf?: ID | null;
  revision?: string | null;
}

/** One change on a takeoff, kept so the review can be traced: who did what, and what it was before. */
export interface TakeoffEvent { at: ISODateTime; by: string; text: string; kind?: 'ai' | 'review' | 'edit' | 'add' | 'signoff' | 'electrical' | 'revision' | 'override'; detId?: ID; before?: unknown; after?: unknown; reason?: string }

/* The electrical chain (see src/api/electrical.ts for the math). */
export type ElecNodeType = 'service' | 'switchgear' | 'transformer' | 'panel' | 'disconnect' | 'generator' | 'ats';
/** documented: read from the drawings (panel schedule, one-line); inferred: suggested by Breeze; manual: set by a person. */
export type ElecOrigin = 'documented' | 'inferred' | 'manual';
export type ElecSystem = 'lighting' | 'power' | 'equipment' | 'fire alarm' | 'low voltage' | 'other';
export interface ElecNode {
  id: ID; name: string; type: ElecNodeType; voltage?: string | null; amps?: number | null;
  /** The node feeding this one, and the circuit in that panel that feeds it. */
  fedFrom?: ID | null; feederCircuitId?: ID | null; fedFromSource?: ElecOrigin;
  feeder?: { conductors?: string | null; conduit?: string | null; lengthFt?: number | null } | null;
  /** The panel item on the plan it stands at. */
  itemId?: string | null; floor?: number | null;
  /** Where the estimator put it when the drawings don't show it, in feet on that floor. */
  spot?: { floor: number; x: number; y: number } | null;
  source: ElecOrigin; page?: number | null; notes?: string;
}
export interface ElecCircuit { id: ID; nodeId: ID; ckt: number | string; desc: string; amps?: number | null; poles: number; va?: number | null; phase?: string | null; source: ElecOrigin; system?: ElecSystem;
  /** How many wires its runs carry, when set by hand (else worked out from the breaker's poles and the switching). */
  wires?: number | null;
  /** Its wire size, when it isn't the takeoff's usual one ("#10 THHN"). */
  wire?: string | null;
  /** What the estimator said about the suggested wiring. Only accepted (or hand-set) circuits are priced by default. */
  decision?: { status: 'accepted' | 'ignored'; by?: string; at: ISODateTime } }
/** Where the loose end of a drawn run goes: the item picked for it, or left open on purpose (null). */
export interface RunJoin { to: string | null; by?: string; at: ISODateTime }
export interface ElecLink { circuitId: ID; source: ElecOrigin; by?: string; at?: ISODateTime }
/** A hand change to a calculated run: a different length (an alternate measurement), or the run left open or proposed on purpose. */
export interface RouteEdit { routeId: string; lengthFt?: number | null; status?: 'approved' | 'open' | 'proposed'; reason: string; by?: string; at: ISODateTime }
export interface ElecSettings {
  branchConduit: string; branchSize: string; branchWire: string; branchConductors: number;
  homerunConduit: string; homerunSize: string;
  feederConduit: string; feederSize: string; feederWire: string; feederConductors: number;
  /** Fixture whip length (ft) and what it is. */
  whipFt: number; whipCable: string;
  /** How far above the ceiling the runs go (ft). */
  plenumFt: number;
  conduitWastePct: number; wireWastePct: number;
  /** Wire left at each box and at the panel for terminations (ft). */
  makeupFt: number; panelMakeupFt: number;
  couplingEveryFt: number; strapEveryFt: number;
  /** Add a box for each fixture whip (off when the fixture assembly already has one). */
  boxPerFixture: boolean;
  /** Height of a panel's top above the floor (ft). */
  panelTopFt: number;
  /** Load limits (VA) used to group devices into suggested circuits. */
  lightingVaLimit: number; powerVaLimit: number;
}
/** One material line worked out from the runs, with the runs and math behind it. */
export interface CalcLine {
  key: string; name: string; group: 'Conduit' | 'Wire' | 'Fittings' | 'Boxes'; unit: 'FT' | 'EA';
  /** Before waste, then with waste (rounded up). */
  baseQty: number; qty: number; wastePct: number;
  allowance: string; formula: string;
  routeIds: string[]; horizFt: number; vertFt: number;
  commodityId?: ID | null;
}
export interface ElectricalData {
  nodes: ElecNode[];
  circuits: ElecCircuit[];
  /** Item or run id to its circuit. */
  links: Record<string, ElecLink>;
  settings?: Partial<ElecSettings>;
  edits?: RouteEdit[];
  /** Loose run ends joined by the estimator, by `<run id>:a` (start) or `<run id>:b` (end). */
  joins?: Record<string, RunJoin>;
  /** Review state of each health-check issue, by issue key. */
  issues?: Record<string, { status: 'open' | 'resolved' | 'accepted'; note?: string; by?: string; at?: ISODateTime; assignee?: string }>;
  /** The wire and conduit a reviewer approved: these lines go into the estimate at sign-off. */
  approved?: { at: ISODateTime; by: string; lines: CalcLine[]; routes: number; replaceAiLengths: boolean; openCritical: number; unlinked: number; reason?: string } | null;
}

/** Where the AI found things on the drawing, in PDF points with the origin at the page's top left, y down. */
export interface DrawingSheet { page: number; sheetNumber?: string | null; title?: string | null; type?: string; sizePt?: [number, number]; normalized?: boolean }
export interface DrawingMark {
  id: ID; detId: ID | null; page: number; box: [number, number, number, number]; confidence: number;
  method?: string; excluded?: string | null;
}
export interface DrawingRun { id: ID; detId: ID | null; page: number; path: [number, number][]; lengthFt?: number | null; confidence: number }
export interface TakeoffMarks { sheets: DrawingSheet[]; marks: DrawingMark[]; runs: DrawingRun[]; modelVersion?: string | null }

/** A manual takeoff item: a count of symbols or a run length, measured on the drawing. Points are in PDF page units. */
export interface Measure {
  id: ID;
  name: string;
  kind: 'count' | 'length';
  color: string;
  commodityId: ID | null;
  wastePct: number;
  marks: MeasureMark[];
  detectionId?: ID;
  /** Wire allowance: feet added for each run, for the drops to the device and the makeup at the panel. */
  dropFt?: number;
  /** Measured in the Building view, walking the 3D model, rather than on a flat sheet. */
  space?: '3d';
  /** A reviewer's hand marks for one line, added in the takeoff review (see src/api/reviewMarks.ts). */
  review?: true;
}
/** One counted spot set or measured run. Points are in PDF page units, so the sheet views show 3D work too. */
export interface MeasureMark {
  id: ID;
  page: number;
  points: [number, number][];
  /** Building view only: height of each point above its floor, in feet. */
  z?: number[];
  /** Building view only: the true 3D length in feet, rises and drops included. */
  lenFt?: number;
  floor?: number;
  by?: string;
  at?: ISODateTime;
  /** Review marks only: this mark adds to the line's count (the AI missed it). */
  adds?: boolean;
}

/** What reviewers add in the Building view besides measurements: floor setup and pinned notes with photos. */
export interface BuildingNote {
  id: ID;
  type: 'issue' | 'missing' | 'note' | 'ok';
  text: string;
  floor: number;
  /** Feet: x east, y south, z above the floor. */
  pos: [number, number, number];
  page?: number;
  photos?: Photo[];
  by?: string;
  at: ISODateTime;
}
export interface BuildingData {
  /** Which floor each sheet shows (page number to floor number, 1 = ground). */
  floors?: Record<number, number>;
  /** Ceiling height in feet on each floor. */
  ceilings?: Record<number, number>;
  notes?: BuildingNote[];
  /** Dimensions left on the model: checked distances that don't go into the takeoff. */
  dims?: BuildingDim[];
  /** Saved camera views of the 3D model (position and target, in model space). */
  views?: BuildingView3D[];
  /** Models from other trades shown with this one (IFC, glTF or OBJ files kept in the project's documents). */
  refModels?: RefModel[];
  /** Marks taken out of the model by hand (the AI marked something that isn't there), by mark id. */
  takenOut?: string[];
}
export type RefTrade = 'architectural' | 'structural' | 'mechanical' | 'plumbing' | 'other';
export interface RefModel {
  id: ID; name: string; fileName: string; format: 'ifc' | 'gltf' | 'glb' | 'obj'; documentId: ID;
  /** The trade a glTF or OBJ file is shown as. IFC objects use their own type and fall back to this. */
  trade: RefTrade;
  /** The file's length unit (IFC is always read in metres). */
  units: 'ft' | 'in' | 'm' | 'mm';
  /** Where the file's origin sits in this building, in feet (x across, y down the sheet, z up), and its turn. */
  offset: [number, number, number]; rotateDeg: number;
  visible: boolean; objects?: number; by?: string; at: ISODateTime;
}
export interface BuildingView3D { id: ID; name: string; p: [number, number, number]; t: [number, number, number]; floor?: number | 'all'; by?: string; at: ISODateTime }
export interface BuildingDim { id: ID; floor: number; pts: [number, number, number][]; color: string; by?: string; at: ISODateTime }

/** A reusable bundle of price-list items estimated as one unit, e.g. a receptacle with its box, ring, plate and wire. */
export interface AssemblyPart { commodityId: ID; qty: number }
export interface Assembly {
  id: ID;
  name: string;
  section: string;
  unit: string;
  parts: AssemblyPart[];
  notes: string;
}

export type LaborFactorKey = 'standard' | 'ceiling12' | 'ceiling16' | 'remodel' | 'hardlid' | 'underground' | 'afterhours';

export interface EstimateLine {
  id: ID;
  section: string;
  description: string;
  commodityId: ID | null;
  assemblyId?: ID | null;
  qty: number;
  unit: string;
  unitCost: number;
  laborHours: number; // per unit, before the labor factor
  factor?: LaborFactorKey;
  area?: string; // breakout: floor, building or phase
  /** Where the quantity came from (AI count, hand measure, calculated runs), and the math behind it. */
  trace?: { source: 'ai' | 'manual' | 'calc' | 'import' | 'estimator'; detail: string; detId?: ID; routeIds?: string[]; horizFt?: number; vertFt?: number; wastePct?: number };
  /** A hand change to a quantity that came from the takeoff, and why. */
  override?: { from: number; reason: string; by: string; at: ISODateTime };
}

/** A saved copy of an estimate at a point in time: when it was sent or approved, or saved by hand. */
export interface EstimateVersion { id: ID; no: number; at: ISODateTime; by: string; label: string; status: EstimateStatus; lines: EstimateLine[]; laborRate: number; markupPct: number; taxPct: number; total: number; adjustments?: EstimateAdjustments }
/** Costs added on top of the lines: labor burden, overhead, general conditions and allowances. */
export interface EstimateAdjustments { burdenPct?: number; overheadPct?: number; generalConditions?: number; allowances?: { id: ID; description: string; amount: number }[]; materialAdjustPct?: number }

export interface Alternate { id: ID; description: string; amount: number; status: 'Proposed' | 'Accepted' | 'Declined' }
export interface Proposal {
  scope: string;
  inclusions: string[];
  exclusions: string[];
  clarifications: string[];
  alternates: Alternate[];
  validDays: number;
}
export type LostReason = 'Price' | 'Scope' | 'Schedule' | 'Relationship' | 'No decision' | 'Other';

export type EstimateStatus = 'Draft' | 'Sent' | 'Approved' | 'Declined';
export interface Estimate {
  id: ID;
  number: string;
  projectId: ID;
  takeoffId: ID | null;
  title: string;
  status: EstimateStatus;
  laborRate: number;
  markupPct: number;
  taxPct: number;
  lines: EstimateLine[];
  createdAt: ISODate;
  jobId?: ID;
  dueDate?: ISODate; // bid due
  sentAt?: ISODate;
  proposal?: Proposal;
  outcome?: { at: ISODate; reason?: LostReason; note?: string };
  /** Saved copies, oldest first. A sent or approved estimate is saved before it changes again. */
  versions?: EstimateVersion[];
  adjustments?: EstimateAdjustments;
  history?: HistoryEntry[];
}

export type JobStatus = 'Scheduled' | 'In Progress' | 'On Hold' | 'Completed';
export type JobType = 'Residential' | 'Commercial' | 'Industrial' | 'Fire Alarm' | 'Low Voltage' | 'Service';
export const JOB_TYPES: JobType[] = ['Commercial', 'Industrial', 'Residential', 'Fire Alarm', 'Low Voltage', 'Service'];
export interface Job {
  id: ID;
  number: string;
  name: string;
  projectId: ID;
  estimateIds: ID[];
  siteAddress: string;
  startDate: ISODate;
  endDate: ISODate;
  teamId: ID | null;
  memberIds: ID[];
  type: JobType;
  status: JobStatus;
  description: string;
  geofence: { lat: number; lng: number; radiusFt: number };
  createdAt: ISODate;
  billing?: 'invoice' | 'payapp';
  retainagePct?: number;
  sov?: SOVLine[];
}

/** Schedule of values: the contract split into lines the GC pays against each month. */
export interface SOVLine { id: ID; item: string; description: string; scheduledValue: number; costCode: string }

export type PayAppStatus = 'Draft' | 'Submitted' | 'Paid';
export interface PayAppLine { sovId: ID; thisPeriod: number } // sovId is an SOV line id, or `co:<change order id>`
export interface PayApp {
  id: ID;
  number: string;
  appNo: number;
  jobId: ID;
  clientId: ID;
  periodTo: ISODate;
  issueDate: ISODate;
  dueDate: ISODate;
  status: PayAppStatus;
  lines: PayAppLine[];
  retainagePct: number;
  releaseRetainage: boolean;
  paidAt?: ISODate;
  notes: string;
  history: HistoryEntry[];
}

export type POStatus = 'Draft' | 'Sent' | 'Partially received' | 'Received';
export interface POLine { id: ID; commodityId: ID | null; description: string; qty: number; unit: string; unitCost: number; received: number }
export interface PurchaseOrder {
  id: ID;
  number: string;
  jobId: ID;
  supplier: string;
  costCode: string;
  orderDate: ISODate;
  needBy: ISODate;
  status: POStatus;
  lines: POLine[];
  notes: string;
  history: HistoryEntry[];
}

export interface SupplierBill {
  id: ID;
  jobId: ID;
  poId: ID | null;
  supplier: string;
  invoiceNo: string;
  costCode: string;
  date: ISODate;
  dueDate: ISODate;
  amount: number;
  status: 'Open' | 'Paid';
  paidAt?: ISODate;
}

export type TaskStatus = 'To do' | 'In progress' | 'Done';
export interface ChecklistItem { id: ID; label: string; done: boolean }
export interface Task {
  id: ID;
  jobId: ID;
  title: string;
  description: string;
  assigneeId: ID | null;
  foremanId: ID | null;
  startDate: ISODate;
  dueDate: ISODate;
  plannedHours: number;
  status: TaskStatus;
  checklist: ChecklistItem[];
  createdAt: ISODate;
}

export interface HistoryEntry { at: ISODateTime; by: string; text: string }

export interface COMaterial { id: ID; description: string; qty: number; unit: string; unitCost: number }
export type COStatus = 'Draft' | 'Submitted' | 'Approved' | 'Rejected';
export interface ChangeOrder {
  id: ID;
  number: string;
  jobId: ID;
  title: string;
  reason: string;
  materials: COMaterial[];
  laborHours: number;
  laborRate: number;
  markupPct: number;
  status: COStatus;
  requestedBy: string;
  createdAt: ISODate;
  history: HistoryEntry[];
  invoiceId?: ID;
}

export type TimeStatus = 'Draft' | 'Submitted' | 'Approved' | 'Rejected';
export interface TimeEntry {
  id: ID;
  number: number;
  memberId: ID;
  jobId: ID;
  taskId: ID | null;
  date: ISODate;
  start: string; // HH:mm
  end: string;
  breakMin: number;
  billable: boolean;
  description: string;
  status: TimeStatus;
  source: 'Web' | 'Mobile app (geofenced)' | 'Mobile app (auto)';
  history: HistoryEntry[];
  /** A worker's request to change this time after it was submitted or approved, waiting for a decision. */
  changeRequest?: { start: string; end: string; breakMin: number; jobId: string; reason: string; by: string; at: string } | null;
}

/** Where a phone was at check-in, measured against the job's fence. */
export interface ClockInLocation { lat: number; lng: number; accuracyFt: number | null; distanceFt: number; inside: boolean }
/** A crew member on the clock: sent by the Field App the moment they check in, closed when they check out. */
export interface ClockIn {
  id: ID;
  memberId: ID;
  jobId: ID;
  taskId: ID | null;
  /** Check-in time (ISO). The phone sends its own time, so a check-in made with no signal keeps its real time. */
  at: string;
  location: ClockInLocation | null;
  /** Null while they are still on the clock. */
  endedAt: string | null;
  /** How they checked in: tapped it, the phone did it on arriving inside the fence, or the office did it. */
  source?: ClockSource;
  /** How it was closed (null while open). */
  endSource?: ClockSource | null;
  /** Why they came here, when they switched from another job (e.g. "Called to another job"). */
  reason?: string | null;
  /** Why they left (e.g. "Material run", "Left the job site"). */
  endReason?: string | null;
  /** The job they said they were heading to when they left this one. */
  nextJobId?: ID | null;
}
export type ClockSource = 'Manual' | 'Auto' | 'Office';

/** Something about the crew a manager should know: a switch between jobs, an automatic check-out, a check-in off the schedule. */
export type CrewAlertKind = 'Switched job' | 'Left site' | 'Arrived' | 'Unscheduled';
export interface CrewAlert {
  id: ID;
  at: string;
  memberId: ID;
  /** The job it is about: where they went, or the site they left. */
  jobId: ID;
  /** For a switch: the job they left. */
  fromJobId: ID | null;
  kind: CrewAlertKind;
  text: string;
  reason: string | null;
}

export interface InvoiceLine { id: ID; description: string; qty: number; unitPrice: number; ref?: string }
export type InvoiceStatus = 'Draft' | 'Sent' | 'Paid' | 'Void';
export interface Invoice {
  id: ID;
  number: string;
  clientId: ID;
  jobId: ID | null;
  lines: InvoiceLine[];
  taxPct: number;
  issueDate: ISODate;
  dueDate: ISODate;
  status: InvoiceStatus;
  paidAt?: ISODate;
  notes: string;
  /** Money received so far (part payments add up here). Worked out by the server from the payments recorded. */
  amountPaid?: number;
  /** Part payments received, newest first (the browser preview keeps them on the invoice). */
  payments?: InvoicePayment[];
}
export interface InvoicePayment { id: ID; amount: number; method: string; reference: string; receivedAt: ISODate }
export type PaymentInput = { amount: number; method?: string; reference?: string; receivedAt?: ISODate };

export type ToolKey = 'circuit' | 'conduit' | 'voltage' | 'measure';
export interface SavedCalc {
  id: ID;
  tool: ToolKey;
  projectId: ID | null;
  label: string;
  inputs: Record<string, unknown>;
  result: string;
  createdAt: ISODateTime;
}

/** The foreman's end-of-day record: who was on site, what got done, what held the crew up. */
export interface DailyReport {
  id: ID;
  jobId: ID;
  date: ISODate;
  authorId: ID;
  crewIds: ID[];
  weather: string;
  workDone: string;
  issues: string;
  photos: Photo[];
  createdAt: ISODateTime;
}
export interface Photo { id: ID; name: string; dataUrl: string }

/** Time and material ticket: extra work done in the field, signed by the GC's super, then priced as a change order. */
export type TMStatus = 'Draft' | 'Signed' | 'Converted';
export interface TMTicket {
  id: ID;
  number: string;
  jobId: ID;
  date: ISODate;
  description: string;
  labor: { memberId: ID; hours: number }[];
  materials: COMaterial[];
  photos: Photo[];
  status: TMStatus;
  signature?: { name: string; title: string; dataUrl: string; at: ISODateTime };
  coId?: ID;
  createdBy: string;
}

export type InspectionKind = 'Underground' | 'Rough-in' | 'Above ceiling' | 'Service' | 'Final';
export type InspectionResult = 'Not scheduled' | 'Scheduled' | 'Passed' | 'Failed';
export interface Inspection { id: ID; kind: InspectionKind; date: ISODate | null; result: InspectionResult; inspector: string; notes: string }
export interface Permit {
  id: ID;
  jobId: ID;
  number: string;
  authority: string;
  type: string;
  appliedAt: ISODate;
  issuedAt: ISODate | null;
  expiresAt: ISODate | null;
  inspections: Inspection[];
}

export interface Activity {
  id: ID;
  at: ISODateTime;
  by: string;
  text: string;
  entity?: { type: 'job' | 'estimate' | 'co' | 'time' | 'invoice' | 'takeoff' | 'task' | 'payapp' | 'po' | 'daily' | 'tm' | 'permit' | 'service' | 'rfi'; id: ID };
  /** Set when the update is about one person (their time was approved or rejected). */
  memberId?: ID;
}

/* Service work: short calls at customer sites, outside estimating. A customer can have many sites (stores, branches). */
export interface ServiceSite {
  id: ID;
  clientId: ID;
  name: string;
  /** The customer's own number for the site, e.g. a store number. */
  storeNumber: string;
  /** Any other id the customer uses (site id, cost center). */
  siteCode: string;
  address: string;
  geofence: { lat: number; lng: number; radiusFt: number } | null;
  contactName: string;
  contactPhone: string;
  notes: string;
  active: boolean;
  createdAt: ISODate;
}
/** A repeat job written once: what's usually done, the checklist and the usual materials. */
export interface ServiceTemplate {
  id: ID;
  name: string;
  description: string;
  priority: ServicePriority;
  checklist: string[];
  materials: COMaterial[];
  estHours: number;
}
export type ServicePriority = 'Routine' | 'Urgent' | 'Emergency';
export type ServiceStatus = 'Open' | 'Scheduled' | 'In Progress' | 'Done' | 'Approved' | 'Invoiced' | 'Cancelled';
/** One trip to the site by one tech. Hours come from the times, less the break. */
export interface ServiceVisit { id: ID; techId: ID; date: ISODate; start: string; end: string; breakMin: number; workDone: string }
export interface ServiceCall {
  id: ID;
  number: string;
  clientId: ID;
  siteId: ID;
  templateId: ID | null;
  /** The earlier call this is a return visit for. */
  callbackOf: ID | null;
  title: string;
  description: string;
  priority: ServicePriority;
  status: ServiceStatus;
  techIds: ID[];
  scheduledFor: ISODate | null;
  checklist: { text: string; done: boolean }[];
  visits: ServiceVisit[];
  materials: COMaterial[];
  notes: string;
  photos: Photo[];
  /** Set when a supervisor approves the finished work, or sends it back. */
  review: { by: string; at: ISODateTime; approved: boolean; note: string } | null;
  invoiceId: ID | null;
  /** Customer PO or work order number, carried to the invoice. */
  customerRef: string;
  createdAt: ISODateTime;
  history: HistoryEntry[];
}

/* Field questions (RFIs): a question raised from the field, answered by the office, kept with the job and the drawing it is about. */
export type QuestionStatus = 'Open' | 'Answered' | 'Closed';
export interface FieldQuestion {
  id: ID;
  number: string;
  jobId: ID;
  taskId: ID | null;
  /** The document (usually a drawing) the question is about, and the page on it. */
  documentId: ID | null;
  documentName: string;
  page: number | null;
  askedById: ID;
  question: string;
  /** Blocking means the crew can't carry on until it's answered. */
  blocking: boolean;
  needBy: ISODate | null;
  photos: Photo[];
  status: QuestionStatus;
  answer: string;
  answeredBy: string;
  answeredAt: ISODateTime | null;
  createdAt: ISODateTime;
  history: HistoryEntry[];
}

export type RedlineKind = 'cloud' | 'line' | 'arrow' | 'text';
export interface Redline { id: ID; page: number; kind: RedlineKind; pts: [number, number][]; text: string; by: string; at: ISODateTime }

/** A drawing the office has approved and issued to the crew on a job. A newer issue of the same drawing supersedes it. */
export type PlanStatus = 'Current' | 'Superseded' | 'Withdrawn';
export interface PlanReview { memberId: ID; name: string; at: ISODateTime }
/** A note the crew leaves on an issued drawing (a page, what they found), closed by the office once dealt with. */
export interface PlanNote { id: ID; page: number | null; text: string; photos: Photo[]; by: string; byId: ID; at: ISODateTime; done: boolean; doneBy?: string; doneAt?: ISODateTime }
export interface FieldPlan {
  id: ID;
  jobId: ID;
  /** Where the file came from: a job or project document (a version of it), or a takeoff's drawing. */
  source: 'document' | 'takeoff';
  documentId: ID | null;
  documentVersion: number | null;
  takeoffId: ID | null;
  title: string;
  revision: string;
  note: string;
  fileName: string;
  status: PlanStatus;
  issuedBy: string;
  issuedAt: ISODateTime;
  supersededBy: ID | null;
  /** Who on the crew has opened and confirmed this issue. */
  reviews: PlanReview[];
  notes: PlanNote[];
  history: HistoryEntry[];
}

export interface Database {
  version: number;
  account: Account | null;
  members: Member[];
  teams: Team[];
  commodities: Commodity[];
  assemblies: Assembly[];
  clients: Client[];
  projects: Project[];
  takeoffs: Takeoff[];
  estimates: Estimate[];
  jobs: Job[];
  tasks: Task[];
  changeOrders: ChangeOrder[];
  timeEntries: TimeEntry[];
  clockIns: ClockIn[];
  crewAlerts: CrewAlert[];
  invoices: Invoice[];
  payApps: PayApp[];
  purchaseOrders: PurchaseOrder[];
  bills: SupplierBill[];
  dailyReports: DailyReport[];
  tmTickets: TMTicket[];
  permits: Permit[];
  calcs: SavedCalc[];
  activity: Activity[];
  serviceSites: ServiceSite[];
  serviceTemplates: ServiceTemplate[];
  serviceCalls: ServiceCall[];
  fieldQuestions: FieldQuestion[];
  fieldPlans: FieldPlan[];
  counters: Record<string, number>;
}
