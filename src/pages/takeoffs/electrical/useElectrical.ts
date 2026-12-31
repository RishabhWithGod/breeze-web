// The takeoff's building scene and its worked-out electrical chain (panels, circuits, runs, material, checks), shared by
// the Circuits & wiring page and the printable plans so both show exactly the same numbers.
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '@/api';
import { analyze } from '@/api/electrical';
import type { ElectricalData, Takeoff } from '@/api/types';
import { useDrawing } from '../pdf/drawing';
import { useTakeoffScene } from '../building/useScene';
import { withCounted, withPanels } from '../building/scene';

export function useElectrical(t: Takeoff | undefined, draft?: ElectricalData | null) {
  const drawing = useDrawing(t);
  const scene = useTakeoffScene(t, drawing);
  const sched = useQuery({ queryKey: ['panelSchedules', t?.id], queryFn: () => api.takeoffs.panelSchedules(t!.id), enabled: !!t });
  const work = draft ?? t?.electrical ?? null;
  const res = useMemo(() => (t && scene ? analyze(withPanels(withCounted(scene, t.measures), work), work, sched.data ?? [], t.detections) : null), [t, scene, work, sched.data]);
  return { scene, res, drawing };
}
