// Roles & permissions: owners and admins turn individual Field App permissions on or off per field role.
// The Node API stores only the cells that differ from the defaults and enforces the same table on every request.
import { useEffect, useState } from 'react';
import { RotateCcw, ShieldCheck, Lock } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useSnapshot } from '@/api/hooks';
import { timeAgo } from '@/lib/format';
import { can, cleanOverrides, FIELD_ACCESS, FIELD_BASICS, FIELD_PERMISSIONS, FIELD_ROLES, overrideCount, roleDefault, type FieldPermission, type FieldRole } from '@/api/calc';
import type { PermissionOverrides } from '@/api/types';
import { Badge, Card, Modal, useConfirm } from '@/components/ui';
import { useRole } from '@/lib/role';


/** The sidebar card on the Team page. Everyone in the office can see the table; only owners and admins can change it. */
export function PermissionsCard() {
  const { data: account } = useAccount();
  const { real } = useRole();
  const [open, setOpen] = useState(false);
  const changed = overrideCount(account?.company.permissions);
  const admin = real === 'Owner' || real === 'Admin';
  return (
    <Card title="Roles & permissions" sub="What each field role can do in the Field App">
      <div className="row between">
        <span className="muted small">{changed ? `${changed} change${changed === 1 ? '' : 's'} from the standard roles` : 'Using the standard roles'}</span>
        {changed > 0 && <Badge tone="info">Custom</Badge>}
      </div>
      <button className="btn btn-secondary btn-sm mt16" onClick={() => setOpen(true)}>
        {admin ? <><ShieldCheck size={15} />Edit permissions</> : <><Lock size={15} />View permissions</>}
      </button>
      <PermissionsEditor open={open} onClose={() => setOpen(false)} editable={admin} />
      <PermissionHistory />
    </Card>
  );
}

/** Who changed what a role can do, and when. Role changes on a person count too, since that is what they can do. */
function PermissionHistory() {
  const { data: db } = useSnapshot();
  const rows = (db?.activity ?? []).filter((a) => /permission|'s role from/.test(a.text)).slice(0, 8);
  if (!rows.length) return <p className="muted small mt16" style={{ marginBottom: 0 }}>No permission changes yet. Every change is recorded here.</p>;
  return (
    <div className="mt16">
      <div className="small strong" style={{ marginBottom: 6 }}>Permission history</div>
      <div className="timeline">{rows.map((a) => (
        <div className="item" key={a.id}><span className="dot" /><div><div className="small">{a.text}</div><div className="meta">{a.by} · {timeAgo(a.at)}</div></div></div>
      ))}</div>
    </div>
  );
}

export function PermissionsEditor({ open, onClose, editable }: { open: boolean; onClose: () => void; editable: boolean }) {
  const { data: account } = useAccount();
  const saved = account?.company.permissions;
  const [draft, setDraft] = useState<PermissionOverrides>({});
  const confirm = useConfirm();
  const save = useAction(api.account.setPermissions, { success: 'Permissions saved. They apply right away, on the web and in the Field App.' });
  useEffect(() => { if (open) setDraft(cleanOverrides(saved)); }, [open, saved]);

  const value = (r: FieldRole, p: FieldPermission) => can(r, p, draft);
  const toggle = (r: FieldRole, p: FieldPermission) => setDraft((d) => cleanOverrides({ ...d, [r]: { ...d[r], [p]: !value(r, p) } }));
  const dirty = JSON.stringify(cleanOverrides(saved)) !== JSON.stringify(draft);
  const changed = overrideCount(draft);
  const close = async () => {
    if (dirty && !(await confirm({ title: 'Discard your changes?', body: 'The permissions stay as they were.', confirmLabel: 'Discard', danger: true }))) return;
    onClose();
  };

  return (
    <Modal open={open} onClose={close} size="wide" title="Roles & permissions"
      sub="Start from the standard roles and turn single permissions on or off for each field role. Nobody in the field ever sees prices, costs, margins or billing."
      footer={editable ? <>
        <button className="btn btn-ghost" disabled={!changed} onClick={() => setDraft({})} style={{ marginRight: 'auto' }}><RotateCcw size={15} />Reset to standard</button>
        <button className="btn btn-secondary" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={!dirty} onClick={async () => { if (await save.run(draft)) onClose(); }}>Save permissions</button>
      </> : <button className="btn btn-secondary" onClick={onClose}>Close</button>}>
      {!editable && <p className="muted small" style={{ marginTop: 0 }}>Only an owner or admin can change these.</p>}
      <div className="table-wrap"><table className="table perm-table">
        <thead><tr><th>Permission</th>{FIELD_ROLES.map((r) => <th key={r} className="center">{r}</th>)}</tr></thead>
        <tbody>
          {FIELD_PERMISSIONS.map((p) => (
            <tr key={p}>
              <td>{FIELD_ACCESS[p].label}</td>
              {FIELD_ROLES.map((r) => {
                const on = value(r, p);
                const custom = on !== roleDefault(r, p);
                return (
                  <td key={r} className="center">
                    <label className="check" title={custom ? `Changed from the standard ${r.toLowerCase()} role` : `Standard for a ${r.toLowerCase()}`}>
                      <input type="checkbox" checked={on} disabled={!editable} onChange={() => toggle(r, p)} aria-label={`${r}: ${FIELD_ACCESS[p].label}`} />
                      {custom && <span className="perm-changed" aria-label="changed">•</span>}
                    </label>
                  </td>
                );
              })}
            </tr>
          ))}
          {FIELD_BASICS.map((b) => (
            <tr key={b} className="muted"><td>{b}</td>{FIELD_ROLES.map((r) => <td key={r} className="center" title="Every field role can do this"><Lock size={13} aria-label="always on" /></td>)}</tr>
          ))}
        </tbody>
      </table></div>
      <p className="muted small">Owners, admins, project managers and estimators keep full office access and are not changed here. A dot marks a cell changed from the standard role.</p>
    </Modal>
  );
}
