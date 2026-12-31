import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import api, { ApiError } from './index';
import { useToast } from '@/components/ui/Toast';

const lists = {
  members: api.members.list,
  teams: api.teams.list,
  commodities: api.commodities.list,
  assemblies: api.assemblies.list,
  clients: api.clients.list,
  projects: api.projects.list,
  takeoffs: api.takeoffs.list,
  estimates: api.estimates.list,
  jobs: api.jobs.list,
  tasks: api.tasks.list,
  changeOrders: api.changeOrders.list,
  timeEntries: api.time.list,
  invoices: api.invoices.list,
  payApps: api.payApps.list,
  purchaseOrders: api.purchaseOrders.list,
  bills: api.bills.list,
  dailyReports: api.dailyReports.list,
  tmTickets: api.tmTickets.list,
  permits: api.permits.list,
  calcs: api.calcs.list,
  activity: api.activity.list,
  crewAlerts: api.crewAlerts.list,
  serviceSites: api.serviceSites.list,
  serviceTemplates: api.serviceTemplates.list,
  serviceCalls: api.serviceCalls.list,
  fieldQuestions: api.fieldQuestions.list,
  fieldPlans: api.fieldPlans.list,
};
type Lists = typeof lists;
type Item<K extends keyof Lists> = Awaited<ReturnType<Lists[K]>>;

/** Fetch a whole collection. */
export function useList<K extends keyof Lists>(key: K, opts: { refetchInterval?: number | false } = {}) {
  const q = useQuery({ queryKey: [key], queryFn: () => lists[key]() as Promise<Item<K>>, ...opts });
  return { ...q, data: (q.data ?? []) as Item<K> };
}

export function useAccount() {
  return useQuery({ queryKey: ['account'], queryFn: api.auth.session, staleTime: Infinity });
}

export function useSnapshot() {
  return useQuery({ queryKey: ['snapshot'], queryFn: api.snapshot });
}

/**
 * Wraps a mutation: invalidates every query on success (the mock backend is tiny, so this is cheap and
 * always correct), and shows errors as toasts unless the caller handles them.
 */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>, opts: { success?: string | ((r: R) => string); silentError?: boolean } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (args: A) => fn(...args),
    onSuccess: (r) => {
      qc.invalidateQueries();
      if (opts.success) toast.success(typeof opts.success === 'function' ? opts.success(r) : opts.success);
    },
    onError: (e) => { if (!opts.silentError) toast.error(e instanceof Error ? e.message : 'Something went wrong'); },
  });
  return {
    /** Resolves to the result, or undefined if the call failed (the error is already shown). */
    run: async (...args: A): Promise<R | undefined> => {
      try { return await m.mutateAsync(args); } catch (e) { if (opts.silentError) throw e; return undefined; }
    },
    pending: m.isPending,
    error: m.error as ApiError | null,
  };
}

/** The signed-in person's notification feed, checked every 30 seconds (no live connection needed). */
export function useNotifications() {
  return useQuery({ queryKey: ['notifications'], queryFn: api.notifications.feed, refetchInterval: 30_000 });
}
