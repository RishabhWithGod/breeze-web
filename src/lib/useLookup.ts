import { useList } from '@/api/hooks';
import { useMemo } from 'react';
import { DEMO_PROJECT } from '@/api/demoTakeoff';
import type { Project } from '@/api/types';

/** Id -> entity maps for the collections screens most often join against. */
export function useLookup() {
  const members = useList('members').data;
  const clients = useList('clients').data;
  const projects = useList('projects').data;
  const jobs = useList('jobs').data;
  const teams = useList('teams').data;
  return useMemo(() => {
    const by = <T extends { id: string }>(l: T[]) => new Map(l.map((x) => [x.id, x]));
    const m = by(members), c = by(clients), p = by(projects), j = by(jobs), t = by(teams);
    return {
      members, clients, projects, jobs, teams,
      member: (id?: string | null) => (id ? m.get(id) : undefined),
      client: (id?: string | null) => (id ? c.get(id) : undefined),
      project: (id?: string | null) => (id === DEMO_PROJECT.id ? (DEMO_PROJECT as Project) : id ? p.get(id) : undefined),
      job: (id?: string | null) => (id ? j.get(id) : undefined),
      team: (id?: string | null) => (id ? t.get(id) : undefined),
      clientOfProject: (pid?: string | null) => (pid ? c.get(p.get(pid)?.clientId ?? '') : undefined),
    };
  }, [members, clients, projects, jobs, teams]);
}
