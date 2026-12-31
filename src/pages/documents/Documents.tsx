// Documents: company files, plus every project's and job's folders in one place.
import { useSearchParams } from 'react-router-dom';
import { useList } from '@/api/hooks';
import { useRole } from '@/lib/role';
import { PageHeader, Seg } from '@/components/ui';
import DocumentBrowser from './DocumentBrowser';

type Level = 'company' | 'project' | 'job';

export default function Documents() {
  const { field } = useRole();
  const [params, setParams] = useSearchParams();
  const projects = useList('projects').data;
  const jobs = useList('jobs').data;
  const level = (params.get('level') as Level) || 'company';
  const projectId = params.get('project') ?? '';
  const jobId = params.get('job') ?? '';
  const set = (p: Record<string, string>) => setParams(Object.fromEntries(Object.entries(p).filter(([, v]) => v)), { replace: true });
  const levels: { key: Level; label: string }[] = [{ key: 'company', label: 'Company' }, ...(field ? [] : [{ key: 'project' as Level, label: 'Projects' }]), { key: 'job', label: 'Jobs' }];
  const pickedProject = projects.find((p) => p.id === projectId);
  const pickedJob = jobs.find((j) => j.id === jobId);

  return (
    <div className="page">
      <PageHeader title="Documents" sub="Drawings, specs, submittals, contracts and photos, organized in folders with every version kept." />
      <div className="row wrap mb16" style={{ gap: 12 }}>
        <Seg options={levels} value={level} onChange={(k) => set({ level: k === 'company' ? '' : k })} />
        {level === 'project' && (
          <select className="select" style={{ width: 'auto', minWidth: 220 }} value={projectId} onChange={(e) => set({ level, project: e.target.value })} aria-label="Project">
            <option value="">Choose a project…</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        {level === 'job' && (
          <select className="select" style={{ width: 'auto', minWidth: 220 }} value={jobId} onChange={(e) => set({ level, job: e.target.value })} aria-label="Job">
            <option value="">Choose a job…</option>
            {jobs.map((j) => <option key={j.id} value={j.id}>{j.number} · {j.name}</option>)}
          </select>
        )}
      </div>
      {level === 'company' && <DocumentBrowser key="company" title="Company documents" sub="Files that aren't tied to one project, like insurance certificates, licenses and price sheets." />}
      {level === 'project' && (pickedProject
        ? <DocumentBrowser key={pickedProject.id} projectId={pickedProject.id} title={pickedProject.name} />
        : <p className="muted">Choose a project to see its documents.</p>)}
      {level === 'job' && (pickedJob
        ? <DocumentBrowser key={pickedJob.id} jobId={pickedJob.id} title={`${pickedJob.number} · ${pickedJob.name}`} />
        : <p className="muted">Choose a job to see its documents.</p>)}
    </div>
  );
}
