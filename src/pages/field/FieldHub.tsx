// /field: field roles get their own Field App; the office gets the live crew board.
import { useRole } from '@/lib/role';
import CrewBoard from './CrewBoard';
import FieldApp from './FieldApp';

export default function FieldHub() {
  return useRole().field ? <FieldApp /> : <CrewBoard />;
}
