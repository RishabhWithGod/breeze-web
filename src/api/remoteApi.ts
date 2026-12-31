// The same API as the browser mock in index.ts, served by the Node backend in server/. Every function keeps the
// mock's name, arguments and return type (the `Api` type enforces it), so no screen changes when the app switches.
// It takes the HTTP function as an argument and imports nothing at runtime, so the mobile apps (../mobile/) reuse it.
import type { Api } from './index';

export type Request = <T>(method: string, path: string, body?: unknown) => Promise<T>;

// The demo sign-in the login page offers; `npm run seed:demo` in server/ creates it.
const DEMO = { email: 'john@abcelectric.com', password: 'Breeze2026!' };

export function buildRemoteApi(request: Request): Api {
  const get = <T,>(path: string) => request<T>('GET', path);
  const post = <T,>(path: string, body: unknown = {}) => request<T>('POST', path, body);
  const patch = <T,>(path: string, body: unknown) => request<T>('PATCH', path, body);
  const put = <T,>(path: string, body: unknown) => request<T>('PUT', path, body);
  const del = (path: string) => request<boolean>('DELETE', path);
  /** Standard list/get/create/update/remove routes for a collection. */
  function crud<T>(base: string) {
    return {
      list: () => get<T[]>(base),
      get: (id: string) => get<T>(`${base}/${id}`),
      create: (data: Omit<T, 'id'>) => post<T>(base, data),
      update: (id: string, p: Partial<T>) => patch<T>(`${base}/${id}`, p),
      remove: (id: string) => del(`${base}/${id}`),
    };
  }
  type A = Api;
  const auth: A['auth'] = {
    session: () => get('/auth/session'),
    // With two-step sign-in on, the server answers the password with a prompt instead of an account. It's thrown so
    // every caller (web and phone apps) stops here; the web sign-in page reads `twoFactor` and asks for the code.
    login: async (email, password) => {
      const r = await post<Awaited<ReturnType<A['auth']['login']>> & { twoFactorRequired?: boolean }>('/auth/login', { email, password });
      if (r?.twoFactorRequired) throw Object.assign(new Error('This account uses two-step sign-in. Please sign in on the Breeze website for now.'), { twoFactor: r });
      return r;
    },
    loadDemo: () => post('/auth/login', DEMO),
    logout: () => post('/auth/logout'),
    emailAvailable: (email) => get(`/auth/email-available?email=${encodeURIComponent(email)}`),
    register: (input) => post('/auth/register', input),
    signupCheckout: (input) => post('/auth/signup-checkout', input),
    changePassword: (current, password) => post('/auth/change-password', { current, password }),
  };
  const account: A['account'] = {
    get: () => get('/account'),
    updateCompany: (p) => patch('/account/company', p),
    updateUser: (p) => patch('/account/user', p),
    setPermissions: (table) => put('/account/permissions', table),
    changePlan: (plan, seats, cycle) => post('/account/plan', { plan, seats, cycle }),
    activate: (card) => post('/account/activate', { card }),
    checkout: () => post('/account/checkout'),
    resetSampleData: (confirm) => post('/account/reset-sample-data', { confirm }),
    completeOnboarding: () => post('/account/onboarding/complete'),
  };
  const members: A['members'] = {
    ...crud('/members'),
    invite: (data) => post('/members/invite', data),
    resend: (id) => post(`/members/${id}/resend`),
    activate: (id, password) => post(`/members/${id}/activate`, { password }),
  };
  const commodities: A['commodities'] = { ...crud('/commodities'), importRows: (rows, mode) => post('/commodities/import', { rows, mode }) };
  const takeoffs: A['takeoffs'] = {
    list: () => get('/takeoffs'),
    get: (id) => get(`/takeoffs/${id}`),
    upload: (data) => post('/takeoffs', data),
    updateDetection: (id, detId, p) => patch(`/takeoffs/${id}/detections/${detId}`, p),
    bulkStatus: (id, ids, status) => post(`/takeoffs/${id}/detections/status`, { ids, status }),
    addDetection: (id, d) => post(`/takeoffs/${id}/detections`, d),
    approve: (id, opts) => post(`/takeoffs/${id}/approve`, opts ?? {}),
    exceptions: (id) => get(`/takeoffs/${id}/exceptions`),
    saveElectrical: (id, data) => put(`/takeoffs/${id}/electrical`, data),
    panelSchedules: (id) => get(`/takeoffs/${id}/panel-schedules`),
    remove: (id) => del(`/takeoffs/${id}`),
    reanalyze: (id) => post(`/takeoffs/${id}/reanalyze`),
    stopAi: (id) => post(`/takeoffs/${id}/stop-ai`),
    aiJobs: (id) => get(`/takeoffs/${id}/jobs`),
    findSimilar: (id, page, bboxPt, name) => post(`/takeoffs/${id}/find-similar`, { page, bboxPt, name }),
    setHasFile: (id, hasFile) => post(`/takeoffs/${id}/has-file`, { hasFile }),
    marks: (id) => get(`/takeoffs/${id}/marks`),
    saveMeasures: (id, measures, scales) => put(`/takeoffs/${id}/measures`, { measures, scales }),
    saveRedlines: (id, redlines) => put(`/takeoffs/${id}/redlines`, { redlines }),
    pushMeasures: (id) => post(`/takeoffs/${id}/measures/push`),
    reviewMarks: (id, body) => post(`/takeoffs/${id}/review-marks`, body),
    saveBuilding: (id, building) => put(`/takeoffs/${id}/building`, building),
  };
  const estimates: A['estimates'] = {
    ...crud('/estimates'),
    create: (data) => post('/estimates', data),
    setStatus: (id, status) => post(`/estimates/${id}/status`, { status }),
    setOutcome: (id, won, reason, note) => post(`/estimates/${id}/outcome`, { won, reason, note }),
    duplicate: (id) => post(`/estimates/${id}/duplicate`),
    saveVersion: (id, label) => post(`/estimates/${id}/versions`, { label }),
    restoreVersion: (id, vid) => post(`/estimates/${id}/versions/${vid}/restore`),
  };
  const jobs: A['jobs'] = {
    list: () => get('/jobs'),
    get: (id) => get(`/jobs/${id}`),
    create: (data) => post('/jobs', data),
    update: (id, p) => patch(`/jobs/${id}`, p),
    setupSOV: (id, retainagePct, lines) => post(`/jobs/${id}/sov`, { retainagePct, lines }),
  };
  const tasks: A['tasks'] = {
    list: () => get('/tasks'),
    create: (data) => post('/tasks', data),
    update: (id, p) => patch(`/tasks/${id}`, p),
    remove: (id) => del(`/tasks/${id}`),
  };
  const changeOrders: A['changeOrders'] = {
    list: () => get('/change-orders'),
    get: (id) => get(`/change-orders/${id}`),
    create: (data, submit) => post('/change-orders', { data, submit }),
    update: (id, p) => patch(`/change-orders/${id}`, p),
    setStatus: (id, status, note) => post(`/change-orders/${id}/status`, { status, note }),
  };
  const time: A['time'] = {
    list: () => get('/time-entries'),
    get: (id) => get(`/time-entries/${id}`),
    create: (data) => post('/time-entries', data),
    update: (id, p) => patch(`/time-entries/${id}`, p),
    setStatus: (ids, status, note) => post('/time-entries/status', { ids, status, note }),
    remove: (id) => del(`/time-entries/${id}`),
    requestChange: (id, body) => post(`/time-entries/${id}/change-request`, body),
    decideChange: (id, approve, note) => post(`/time-entries/${id}/change-request/decide`, { approve, note }),
    payroll: (from, to) => get(`/time-entries/payroll?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
  };
  const onlinePay: A['onlinePay'] = {
    status: () => get('/integrations/payments'),
    start: () => post('/integrations/payments/connect'),
    stop: () => post('/integrations/payments/disconnect'),
  };
  const invoices: A['invoices'] = {
    list: () => get('/invoices'),
    get: (id) => get(`/invoices/${id}`),
    create: (data, coIds = []) => post('/invoices', { data, coIds }),
    setStatus: (id, status) => post(`/invoices/${id}/status`, { status }),
    send: (id, to, message) => post(`/invoices/${id}/send`, { to, message }),
    addPayment: (id, p) => post(`/invoices/${id}/payments`, p),
    payLink: (id) => get(`/invoices/${id}/pay-link`),
    payments: (id) => get(`/payments?entityType=invoice&entityId=${encodeURIComponent(id)}`),
  };
  const payApps: A['payApps'] = {
    list: () => get('/pay-apps'),
    get: (id) => get(`/pay-apps/${id}`),
    create: (jobId) => post('/pay-apps', { jobId }),
    update: (id, p) => patch(`/pay-apps/${id}`, p),
    setStatus: (id, status) => post(`/pay-apps/${id}/status`, { status }),
    send: (id, to, message) => post(`/pay-apps/${id}/send`, { to, message }),
    remove: (id) => del(`/pay-apps/${id}`),
  };
  const purchaseOrders: A['purchaseOrders'] = {
    list: () => get('/purchase-orders'),
    get: (id) => get(`/purchase-orders/${id}`),
    create: (data, send) => post('/purchase-orders', { data, send }),
    update: (id, p) => patch(`/purchase-orders/${id}`, p),
    send: (id) => post(`/purchase-orders/${id}/send`),
    receive: (id, qty) => post(`/purchase-orders/${id}/receive`, { qty }),
    remove: (id) => del(`/purchase-orders/${id}`),
  };
  const bills: A['bills'] = {
    list: () => get('/bills'),
    create: (data) => post('/bills', data),
    setStatus: (id, status) => post(`/bills/${id}/status`, { status }),
    remove: (id) => del(`/bills/${id}`),
  };
  const dailyReports: A['dailyReports'] = {
    list: () => get('/daily-reports'),
    create: (data) => post('/daily-reports', data),
    update: (id, p) => patch(`/daily-reports/${id}`, p),
    remove: (id) => del(`/daily-reports/${id}`),
  };
  const serviceSites: A['serviceSites'] = {
    list: () => get('/service/sites'),
    create: (d) => post('/service/sites', d),
    update: (id, p) => patch(`/service/sites/${id}`, p),
    remove: (id) => del(`/service/sites/${id}`),
  };
  const serviceTemplates: A['serviceTemplates'] = {
    list: () => get('/service/templates'),
    create: (d) => post('/service/templates', d),
    update: (id, p) => patch(`/service/templates/${id}`, p),
    remove: (id) => del(`/service/templates/${id}`),
  };
  const serviceCalls: A['serviceCalls'] = {
    list: () => get('/service/calls'),
    get: (id) => get(`/service/calls/${id}`),
    create: (d) => post('/service/calls', d),
    update: (id, p) => patch(`/service/calls/${id}`, p),
    addVisit: (id, v) => post(`/service/calls/${id}/visits`, v),
    removeVisit: (id, visitId) => request<Awaited<ReturnType<Api['serviceCalls']['removeVisit']>>>('DELETE', `/service/calls/${id}/visits/${visitId}`),
    setStatus: (id, status, note) => post(`/service/calls/${id}/status`, { status, note }),
    review: (id, approve, note) => post(`/service/calls/${id}/review`, { approve, note }),
    invoice: (ids) => post('/service/calls/invoice', { ids }),
  };
  const tmTickets: A['tmTickets'] = {
    list: () => get('/tm-tickets'),
    get: (id) => get(`/tm-tickets/${id}`),
    create: (data) => post('/tm-tickets', data),
    update: (id, p) => patch(`/tm-tickets/${id}`, p),
    sign: (id, signature) => post(`/tm-tickets/${id}/sign`, signature),
    convert: (id) => post(`/tm-tickets/${id}/convert`),
    remove: (id) => del(`/tm-tickets/${id}`),
  };
  const permits: A['permits'] = {
    list: () => get('/permits'),
    create: (data) => post('/permits', data),
    update: (id, p) => patch(`/permits/${id}`, p),
    updateInspection: (id, inspectionId, p) => patch(`/permits/${id}/inspections/${inspectionId}`, p),
    addInspection: (id, kind) => post(`/permits/${id}/inspections`, { kind }),
    remove: (id) => del(`/permits/${id}`),
  };
  const fieldQuestions: A['fieldQuestions'] = {
    list: () => get('/questions'),
    get: (id) => get(`/questions/${id}`),
    create: (data) => post('/questions', data),
    update: (id, p) => patch(`/questions/${id}`, p),
    answer: (id, answer) => post(`/questions/${id}/answer`, { answer }),
    close: (id, reopen = false) => post(`/questions/${id}/close`, { reopen }),
    remove: (id) => del(`/questions/${id}`),
  };
  const fieldPlans: A['fieldPlans'] = {
    list: () => get('/plans'),
    issue: (data) => post('/plans', data),
    withdraw: (id) => post(`/plans/${id}/withdraw`, {}),
    review: (id) => post(`/plans/${id}/review`, {}),
    addNote: (id, note) => post(`/plans/${id}/notes`, note),
    noteDone: (id, noteId, done = true) => post(`/plans/${id}/notes/${noteId}/done`, { done }),
  };
  const calcs: A['calcs'] = { list: () => get('/calcs'), save: (c) => post('/calcs', c), remove: (id) => del(`/calcs/${id}`) };
  return {
    auth, account, members, commodities, takeoffs, estimates, jobs, tasks, changeOrders, time, onlinePay, invoices, payApps, purchaseOrders, bills,
    dailyReports, tmTickets, permits, calcs, serviceSites, serviceTemplates, serviceCalls, fieldQuestions, fieldPlans,
    failures: { list: () => get('/failures'), report: (d) => post('/failures', d), resolve: (ids, done = true) => post('/failures/resolve', { ids, done }) },
    clockIns: { list: () => get('/clock-ins'), start: (d) => post('/clock-ins', d), end: (d = {}) => post('/clock-ins/end', d) },
    crewAlerts: { list: () => get('/crew-alerts') },
    pushTokens: { register: (d) => post('/push-tokens', d) },
    teams: crud('/teams'), assemblies: crud('/assemblies'), clients: crud('/clients'), projects: crud('/projects'),
    activity: { list: () => get('/activity') },
    notifications: {
      feed: () => get('/notifications'),
      markRead: (ids) => post('/notifications/read', { ids }),
      markAllRead: () => post('/notifications/read-all'),
      setPreferences: (prefs) => put('/notifications/preferences', { prefs }),
    },
    snapshot: () => get('/snapshot'),
    assistant: { ask: (q) => post('/assistant', q) },
  };
}
