// How each collection in src/api/types.ts maps to its table. The generic repository (repo.ts) uses this to read
// rows into the app's shapes, write them back, and validate patches field by field.
import type { Database } from '@shared/types';

export type Kind = 'text' | 'num' | 'int' | 'bool' | 'json' | 'date' | 'ts' | 'time' | 'uuid' | 'uuids';
export interface FieldSpec {
  key: string;
  col: string;
  kind: Kind;
  /** How a SQL null comes back: 'null' keeps null (e.g. teamId), 'omit' leaves the key off (optional fields). */
  nullAs?: 'null' | 'omit';
  /** Set by the server only: ignored in client patches. */
  readonly?: boolean;
  /** Money or cost: field roles never see it. */
  money?: boolean;
  /** Allowed values for text fields. */
  oneOf?: readonly string[];
}
export interface TableSpec { table: string; fields: FieldSpec[]; order: string }

const snake = (k: string) => k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
type Opts = Omit<FieldSpec, 'key' | 'col' | 'kind'> & { col?: string };
const f = (key: string, kind: Kind, o: Opts = {}): FieldSpec => ({ key, col: o.col ?? snake(key), kind, ...o });
const id = f('id', 'uuid', { readonly: true });
const opt = { nullAs: 'omit' } as const;
const nul = { nullAs: 'null' } as const;

export type Coll = Exclude<keyof Database, 'version' | 'account' | 'counters'>;

export const TABLES: Record<Coll, TableSpec> = {
  members: { table: 'members', order: 'invited_at, name', fields: [
    id, f('name', 'text'), f('email', 'text'), f('phone', 'text'),
    f('role', 'text', { oneOf: ['Owner', 'Admin', 'Project Manager', 'Estimator', 'Foreman', 'Journeyman', 'Apprentice'] }),
    f('teamId', 'uuid', nul), f('hourlyCost', 'num', { money: true }),
    f('status', 'text', { readonly: true }), f('invitedAt', 'date', { readonly: true }),
  ] },
  teams: { table: 'teams', order: 'name', fields: [id, f('name', 'text')] },
  commodities: { table: 'commodities', order: 'category, name', fields: [
    id, f('category', 'text'), f('name', 'text'), f('unit', 'text'), f('unitCost', 'num', { money: true }), f('laborHours', 'num'), f('sku', 'text', opt),
  ] },
  assemblies: { table: 'assemblies', order: 'section, name', fields: [
    id, f('name', 'text'), f('section', 'text'), f('unit', 'text'), f('parts', 'json'), f('notes', 'text'),
  ] },
  clients: { table: 'clients', order: 'name', fields: [
    id, f('name', 'text'), f('contactName', 'text'), f('email', 'text'), f('phone', 'text'), f('address', 'text'),
    f('laborRate', 'num', { money: true }), f('notes', 'text'), f('createdAt', 'date', { readonly: true }),
  ] },
  projects: { table: 'projects', order: 'created_at desc, name', fields: [
    id, f('clientId', 'uuid'), f('name', 'text'), f('address', 'text'), f('startDate', 'date'), f('endDate', 'date'),
    f('memberIds', 'uuids'), f('status', 'text', { oneOf: ['Bidding', 'Active', 'Completed', 'On Hold'] }), f('description', 'text'),
    f('createdAt', 'date', { readonly: true }),
  ] },
  takeoffs: { table: 'takeoffs', order: 'uploaded_at desc', fields: [
    id, f('projectId', 'uuid'), f('fileName', 'text'), f('fileSizeMb', 'num'), f('pages', 'int'),
    f('status', 'text', { readonly: true }), f('progress', 'int', { readonly: true }), f('detections', 'json', { readonly: true }),
    f('uploadedAt', 'ts', { readonly: true }), f('approvedAt', 'ts', { ...opt, readonly: true }), f('estimateId', 'uuid', { ...opt, readonly: true }),
    f('measures', 'json', opt), f('scales', 'json', opt), f('hasFile', 'bool', { readonly: true }),
    f('aiNotices', 'json', { readonly: true }), f('building', 'json', { ...opt, readonly: true }), f('redlines', 'json', { ...opt, readonly: true }),
    f('electrical', 'json', { ...opt, readonly: true }), f('history', 'json', { ...opt, readonly: true }),
    f('revisionOf', 'uuid', { ...nul, readonly: true }), f('revision', 'text', { ...nul, readonly: true }),
  ] },
  estimates: { table: 'estimates', order: 'created_at desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('projectId', 'uuid'), f('takeoffId', 'uuid', { ...nul, readonly: true }), f('title', 'text'),
    f('status', 'text', { readonly: true }), f('laborRate', 'num', { money: true }), f('markupPct', 'num', { money: true }), f('taxPct', 'num', { money: true }),
    f('lines', 'json', { money: true }), f('createdAt', 'date', { readonly: true }), f('jobId', 'uuid', { ...opt, readonly: true }),
    f('dueDate', 'date', opt), f('sentAt', 'date', { ...opt, readonly: true }), f('proposal', 'json', opt), f('outcome', 'json', { ...opt, readonly: true }),
    f('versions', 'json', { ...opt, readonly: true, money: true }), f('adjustments', 'json', { ...opt, money: true }), f('history', 'json', { ...opt, readonly: true }),
  ] },
  jobs: { table: 'jobs', order: 'created_at desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('name', 'text'), f('projectId', 'uuid'), f('estimateIds', 'uuids'),
    f('siteAddress', 'text'), f('startDate', 'date'), f('endDate', 'date'), f('teamId', 'uuid', nul), f('memberIds', 'uuids'),
    f('type', 'text', { oneOf: ['Residential', 'Commercial', 'Industrial', 'Fire Alarm', 'Low Voltage', 'Service'] }), f('status', 'text', { oneOf: ['Scheduled', 'In Progress', 'On Hold', 'Completed'] }),
    f('description', 'text'), f('geofence', 'json'), f('createdAt', 'date', { readonly: true }),
    f('billing', 'text', { ...opt, readonly: true }), f('retainagePct', 'num', { ...opt, readonly: true, money: true }), f('sov', 'json', { ...opt, readonly: true, money: true }),
  ] },
  tasks: { table: 'tasks', order: 'start_date, created_at', fields: [
    id, f('jobId', 'uuid'), f('title', 'text'), f('description', 'text'), f('assigneeId', 'uuid', nul), f('foremanId', 'uuid', nul),
    f('startDate', 'date'), f('dueDate', 'date'), f('plannedHours', 'num'), f('status', 'text', { oneOf: ['To do', 'In progress', 'Done'] }),
    f('checklist', 'json'), f('createdAt', 'date', { readonly: true }),
  ] },
  changeOrders: { table: 'change_orders', order: 'created_at desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('jobId', 'uuid'), f('title', 'text'), f('reason', 'text'), f('materials', 'json', { money: true }),
    f('laborHours', 'num'), f('laborRate', 'num', { money: true }), f('markupPct', 'num', { money: true }), f('status', 'text', { readonly: true }),
    f('requestedBy', 'text'), f('createdAt', 'date', { readonly: true }), f('history', 'json', { readonly: true }), f('invoiceId', 'uuid', { ...opt, readonly: true }),
  ] },
  timeEntries: { table: 'time_entries', order: 'date desc, number desc', fields: [
    id, f('number', 'int', { readonly: true }), f('memberId', 'uuid'), f('jobId', 'uuid'), f('taskId', 'uuid', nul), f('date', 'date'),
    f('start', 'time', { col: 'start_time' }), f('end', 'time', { col: 'end_time' }), f('breakMin', 'int'), f('billable', 'bool'), f('description', 'text'),
    f('status', 'text', { readonly: true }), f('source', 'text', { oneOf: ['Web', 'Mobile app (geofenced)', 'Mobile app (auto)'] }), f('history', 'json', { readonly: true }),
    f('changeRequest', 'json', { ...nul, readonly: true }),
  ] },
  clockIns: { table: 'clock_ins', order: 'at desc', fields: [
    id, f('memberId', 'uuid'), f('jobId', 'uuid'), f('taskId', 'uuid', nul), f('at', 'ts'), f('endedAt', 'ts', nul), f('location', 'json', nul),
    f('source', 'text', { oneOf: ['Manual', 'Auto', 'Office'] }), f('endSource', 'text', nul), f('reason', 'text', nul), f('endReason', 'text', nul), f('nextJobId', 'uuid', nul),
  ] },
  crewAlerts: { table: 'crew_alerts', order: 'at desc', fields: [
    id, f('at', 'ts'), f('memberId', 'uuid'), f('jobId', 'uuid'), f('fromJobId', 'uuid', nul),
    f('kind', 'text', { oneOf: ['Switched job', 'Left site', 'Arrived', 'Unscheduled'] }), f('text', 'text'), f('reason', 'text', nul),
  ] },
  invoices: { table: 'invoices', order: 'issue_date desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('clientId', 'uuid'), f('jobId', 'uuid', nul), f('lines', 'json'), f('taxPct', 'num'),
    f('issueDate', 'date'), f('dueDate', 'date'), f('status', 'text', { readonly: true }), f('paidAt', 'date', { ...opt, readonly: true }), f('notes', 'text'),
  ] },
  payApps: { table: 'pay_apps', order: 'job_id, app_no', fields: [
    id, f('number', 'text', { readonly: true }), f('appNo', 'int', { readonly: true }), f('jobId', 'uuid', { readonly: true }), f('clientId', 'uuid', { readonly: true }),
    f('periodTo', 'date'), f('issueDate', 'date'), f('dueDate', 'date'), f('status', 'text', { readonly: true }), f('lines', 'json'),
    f('retainagePct', 'num'), f('releaseRetainage', 'bool'), f('paidAt', 'date', { ...opt, readonly: true }), f('notes', 'text'), f('history', 'json', { readonly: true }),
  ] },
  purchaseOrders: { table: 'purchase_orders', order: 'order_date desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('jobId', 'uuid'), f('supplier', 'text'), f('costCode', 'text'), f('orderDate', 'date'), f('needBy', 'date'),
    f('status', 'text', { readonly: true }), f('lines', 'json'), f('notes', 'text'), f('history', 'json', { readonly: true }),
  ] },
  bills: { table: 'bills', order: 'date desc', fields: [
    id, f('jobId', 'uuid'), f('poId', 'uuid', nul), f('supplier', 'text'), f('invoiceNo', 'text'), f('costCode', 'text'), f('date', 'date'), f('dueDate', 'date'),
    f('amount', 'num'), f('status', 'text', { readonly: true }), f('paidAt', 'date', { ...opt, readonly: true }),
  ] },
  dailyReports: { table: 'daily_reports', order: 'date desc, created_at desc', fields: [
    id, f('jobId', 'uuid'), f('date', 'date'), f('authorId', 'uuid'), f('crewIds', 'uuids'), f('weather', 'text'), f('workDone', 'text'), f('issues', 'text'),
    f('photos', 'json'), f('createdAt', 'ts', { readonly: true }),
  ] },
  tmTickets: { table: 'tm_tickets', order: 'date desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('jobId', 'uuid'), f('date', 'date'), f('description', 'text'), f('labor', 'json'), f('materials', 'json'),
    f('photos', 'json'), f('status', 'text', { readonly: true }), f('signature', 'json', { ...opt, readonly: true }), f('coId', 'uuid', { ...opt, readonly: true }),
    f('createdBy', 'text', { readonly: true }),
  ] },
  permits: { table: 'permits', order: 'applied_at', fields: [
    id, f('jobId', 'uuid'), f('number', 'text'), f('authority', 'text'), f('type', 'text'), f('appliedAt', 'date'), f('issuedAt', 'date', nul),
    f('expiresAt', 'date', nul), f('inspections', 'json', { readonly: true }),
  ] },
  calcs: { table: 'saved_calcs', order: 'created_at desc', fields: [
    id, f('tool', 'text', { oneOf: ['circuit', 'conduit', 'voltage', 'measure'] }), f('projectId', 'uuid', nul), f('label', 'text'), f('inputs', 'json'),
    f('result', 'text'), f('createdAt', 'ts', { readonly: true }),
  ] },
  serviceSites: { table: 'service_sites', order: 'name', fields: [
    id, f('clientId', 'uuid'), f('name', 'text'), f('storeNumber', 'text'), f('siteCode', 'text'), f('address', 'text'), f('geofence', 'json', nul),
    f('contactName', 'text'), f('contactPhone', 'text'), f('notes', 'text'), f('active', 'bool'), f('createdAt', 'date', { readonly: true }),
  ] },
  serviceTemplates: { table: 'service_templates', order: 'name', fields: [
    id, f('name', 'text'), f('description', 'text'), f('priority', 'text', { oneOf: ['Routine', 'Urgent', 'Emergency'] }), f('checklist', 'json'),
    f('materials', 'json'), f('estHours', 'num'),
  ] },
  serviceCalls: { table: 'service_calls', order: 'created_at desc, number desc', fields: [
    id, f('number', 'text', { readonly: true }), f('clientId', 'uuid', { readonly: true }), f('siteId', 'uuid'), f('templateId', 'uuid', { ...nul, readonly: true }),
    f('callbackOf', 'uuid', { ...nul, readonly: true }), f('title', 'text'), f('description', 'text'), f('priority', 'text', { oneOf: ['Routine', 'Urgent', 'Emergency'] }),
    f('status', 'text', { readonly: true }), f('techIds', 'uuids'), f('scheduledFor', 'date', nul), f('checklist', 'json'), f('visits', 'json', { readonly: true }),
    f('materials', 'json'), f('notes', 'text'), f('photos', 'json', { readonly: true }), f('review', 'json', { ...nul, readonly: true }),
    f('invoiceId', 'uuid', { ...nul, readonly: true }), f('customerRef', 'text'), f('createdAt', 'ts', { readonly: true }), f('history', 'json', { readonly: true }),
  ] },
  fieldQuestions: { table: 'field_questions', order: 'created_at desc', fields: [
    id, f('number', 'text', { readonly: true }), f('jobId', 'uuid', { readonly: true }), f('taskId', 'uuid', nul), f('documentId', 'uuid', nul),
    f('documentName', 'text'), f('page', 'int', nul), f('askedById', 'uuid', { readonly: true }), f('question', 'text'),
    f('blocking', 'bool'), f('needBy', 'date', nul), f('photos', 'json', { readonly: true }), f('status', 'text', { readonly: true }),
    f('answer', 'text', { readonly: true }), f('answeredBy', 'text', { readonly: true }), f('answeredAt', 'ts', { ...nul, readonly: true }),
    f('createdAt', 'ts', { readonly: true }), f('history', 'json', { readonly: true }),
  ] },
  fieldPlans: { table: 'field_plans', order: 'issued_at desc', fields: [
    id, f('jobId', 'uuid', { readonly: true }), f('source', 'text', { readonly: true }), f('documentId', 'uuid', { ...nul, readonly: true }),
    f('documentVersion', 'int', { ...nul, readonly: true }), f('takeoffId', 'uuid', { ...nul, readonly: true }), f('title', 'text'), f('revision', 'text'),
    f('note', 'text'), f('fileName', 'text', { readonly: true }), f('status', 'text', { readonly: true }), f('issuedBy', 'text', { readonly: true }),
    f('issuedAt', 'ts', { readonly: true }), f('supersededBy', 'uuid', { ...nul, readonly: true }), f('reviews', 'json', { readonly: true }),
    f('notes', 'json', { readonly: true }), f('history', 'json', { readonly: true }),
  ] },
  activity: { table: 'activity', order: 'at desc', fields: [
    id, f('at', 'ts'), f('by', 'text'), f('text', 'text'), f('entityType', 'text', opt), f('entityId', 'uuid', opt), f('memberId', 'uuid', opt),
  ] },
};

export const LABELS: Record<Coll, string> = {
  members: 'Member', teams: 'Team', commodities: 'Item', assemblies: 'Assembly', clients: 'Client', projects: 'Project', takeoffs: 'Takeoff',
  estimates: 'Estimate', jobs: 'Job', tasks: 'Task', changeOrders: 'Change order', timeEntries: 'Time entry', clockIns: 'Check-in', crewAlerts: 'Crew alert', invoices: 'Invoice',
  payApps: 'Pay application', purchaseOrders: 'Purchase order', bills: 'Bill', dailyReports: 'Daily report', tmTickets: 'T&M ticket',
  permits: 'Permit', calcs: 'Saved calculation', activity: 'Activity', serviceSites: 'Site', serviceTemplates: 'Service template', serviceCalls: 'Service call', fieldQuestions: 'Field question', fieldPlans: 'Plan',
};
