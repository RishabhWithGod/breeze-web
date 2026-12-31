// Sample service work for the demo workspace: a retail customer with several stores, a template for a repeat call,
// and calls at each step (approved, waiting for review, scheduled, and a return visit).
import type { Client, Database, ServiceCall, ServiceSite, ServiceTemplate } from './types';
import { addDays, today } from '@/lib/format';

export function applyServiceDemo(db: Database): Database {
  const t = today();
  const at = (d: number, hhmm: string) => new Date(`${addDays(t, d)}T${hhmm}:00`).toISOString();
  const client: Client = {
    id: 'cl-mart', name: 'Corner Mart Stores', contactName: 'Dana Ruiz', email: 'facilities@cornermart.example', phone: '(614) 555-0188',
    address: '2200 Corporate Dr, Columbus, OH', laborRate: 95, notes: 'Service calls need the store PO number on the invoice.', createdAt: addDays(t, -90),
  };
  const site = (id: string, storeNumber: string, name: string, address: string, lat: number, lng: number): ServiceSite => ({
    id, clientId: client.id, name, storeNumber, siteCode: `CM-${storeNumber}`, address, geofence: { lat, lng, radiusFt: 300 },
    contactName: 'Store manager', contactPhone: '(614) 555-01' + storeNumber.slice(-2), notes: '', active: true, createdAt: addDays(t, -90),
  });
  const sites = [
    site('ss-112', '112', 'Corner Mart Clintonville', '3400 N High St, Columbus, OH', 40.035, -83.015),
    site('ss-118', '118', 'Corner Mart Grandview', '1200 W 5th Ave, Columbus, OH', 39.988, -83.045),
    site('ss-205', '205', 'Corner Mart Westerville', '50 S State St, Westerville, OH', 40.125, -82.93),
  ];
  const tpl: ServiceTemplate = {
    id: 'st-lot', name: 'Parking lot light out', description: 'One or more pole lights out in the lot. Check photocell, lamp or driver, and the breaker.',
    priority: 'Routine', checklist: ['Check the breaker and the photocell', 'Replace the failed part', 'Test at dusk or with the photocell covered', 'Photo of the fixture working'],
    materials: [{ id: 'tm-1', description: 'LED pole light driver', qty: 1, unit: 'EA', unitCost: 68 }], estHours: 2,
  };
  const h = (d: number, hhmm: string, by: string, text: string) => ({ at: at(d, hhmm), by, text });
  const calls: ServiceCall[] = [
    {
      id: 'sc-1', number: 'SC-0001', clientId: client.id, siteId: 'ss-112', templateId: tpl.id, callbackOf: null, title: 'Parking lot light out', description: 'Two poles dark on the north side.',
      priority: 'Routine', status: 'Approved', techIds: ['m-adam'], scheduledFor: addDays(t, -6),
      checklist: tpl.checklist.map((text) => ({ text, done: true })),
      visits: [{ id: 'v-1', techId: 'm-adam', date: addDays(t, -6), start: '15:00', end: '17:30', breakMin: 0, workDone: 'Replaced driver on pole 3, photocell on pole 4. Both on.' }],
      materials: [{ id: 'm-1', description: 'LED pole light driver', qty: 1, unit: 'EA', unitCost: 68 }, { id: 'm-2', description: 'Twist-lock photocell', qty: 1, unit: 'EA', unitCost: 14.5 }],
      notes: '', photos: [], review: { by: 'Matt Smith', at: at(-5, '09:10'), approved: true, note: '' }, invoiceId: null, customerRef: '45512', createdAt: at(-7, '10:00'),
      history: [h(-5, '09:10', 'Matt Smith', 'Work approved for billing'), h(-6, '17:35', 'Adam Smith', 'Marked done, waiting for review'), h(-7, '10:00', 'John Smith', 'Call opened from template Parking lot light out')],
    },
    {
      id: 'sc-2', number: 'SC-0002', clientId: client.id, siteId: 'ss-118', templateId: null, callbackOf: null, title: 'Cooler circuit tripping', description: 'Walk-in cooler breaker trips in the afternoon.',
      priority: 'Urgent', status: 'Done', techIds: ['m-adam'], scheduledFor: addDays(t, -1),
      checklist: [{ text: 'Megger the compressor circuit', done: true }, { text: 'Check the breaker and the lugs', done: true }],
      visits: [{ id: 'v-2', techId: 'm-adam', date: addDays(t, -1), start: '08:00', end: '11:15', breakMin: 15, workDone: 'Loose lug on the 30A breaker, heat damage. Replaced breaker and re-terminated. Ran 2 hours, no trip.' }],
      materials: [{ id: 'm-3', description: '30A/2P Circuit Breaker', qty: 1, unit: 'EA', unitCost: 42 }],
      notes: 'Recommend checking the other cooler circuits at the next visit.', photos: [], review: null, invoiceId: null, customerRef: '45530', createdAt: at(-2, '13:00'),
      history: [h(-1, '11:20', 'Adam Smith', 'Marked done, waiting for review'), h(-2, '13:00', 'John Smith', 'Call opened')],
    },
    {
      id: 'sc-3', number: 'SC-0003', clientId: client.id, siteId: 'ss-205', templateId: tpl.id, callbackOf: null, title: 'Parking lot light out', description: 'Pole by the entrance is dark.',
      priority: 'Routine', status: 'Scheduled', techIds: ['m-jake'], scheduledFor: addDays(t, 1),
      checklist: tpl.checklist.map((text) => ({ text, done: false })), visits: [], materials: [{ id: 'm-4', description: 'LED pole light driver', qty: 1, unit: 'EA', unitCost: 68 }],
      notes: '', photos: [], review: null, invoiceId: null, customerRef: '', createdAt: at(-1, '16:00'),
      history: [h(-1, '16:00', 'John Smith', 'Call opened from template Parking lot light out')],
    },
    {
      id: 'sc-4', number: 'SC-0004', clientId: client.id, siteId: 'ss-112', templateId: null, callbackOf: 'sc-1', title: 'Return visit: Parking lot light out', description: 'Pole 4 out again at night.',
      priority: 'Urgent', status: 'Open', techIds: [], scheduledFor: null, checklist: [], visits: [], materials: [], notes: '', photos: [], review: null, invoiceId: null,
      customerRef: '', createdAt: at(0, '08:30'), history: [h(0, '08:30', 'John Smith', 'Call opened, a return visit for SC-0001')],
    },
  ];
  db.clients = [...db.clients.filter((c) => c.id !== client.id), client];
  db.serviceSites = sites;
  db.serviceTemplates = [tpl];
  db.serviceCalls = calls;
  db.counters = { ...db.counters, service: 4 };
  return db;
}
