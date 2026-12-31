// My profile on its own page, for everyone: field roles can't open Settings (company and billing), but they still
// keep their name and title and set up two-step sign-in here.
import { PageHeader } from '@/components/ui';
import { ProfileTab } from './Settings';

export default function Profile() {
  return (
    <div className="page" style={{ maxWidth: 1040 }}>
      <PageHeader title="My profile" sub="Your name, title and two-step sign-in." />
      <ProfileTab />
    </div>
  );
}
