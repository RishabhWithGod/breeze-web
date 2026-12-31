import { lazy } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAccount } from '@/api/hooks';
import AppLayout from '@/components/layout/AppLayout';
import { Spinner } from '@/components/ui';
import Login from '@/pages/auth/Login';
import Signup from '@/pages/auth/Signup';
import { AcceptInvite, ForgotPassword, ResetPassword } from '@/pages/auth/AccountLinks';
import Dashboard from '@/pages/Dashboard';
const Clients = lazy(() => import('@/pages/clients/Clients'));
const ClientDetail = lazy(() => import('@/pages/clients/ClientDetail'));
const Projects = lazy(() => import('@/pages/projects/Projects'));
const ProjectDetail = lazy(() => import('@/pages/projects/ProjectDetail'));
const Takeoffs = lazy(() => import('@/pages/takeoffs/Takeoffs'));
const TakeoffDetail = lazy(() => import('@/pages/takeoffs/TakeoffDetail'));
const TakeoffViewer = lazy(() => import('@/pages/takeoffs/TakeoffViewer'));
const PdfMeasure = lazy(() => import('@/pages/takeoffs/PdfMeasure'));
const CircuitsPage = lazy(() => import('@/pages/takeoffs/electrical/CircuitsPage'));
const RevisionCompare = lazy(() => import('@/pages/takeoffs/RevisionCompare'));
const PrintPlans = lazy(() => import('@/pages/takeoffs/electrical/PrintPlans'));
const Estimates = lazy(() => import('@/pages/estimates/Estimates'));
const EstimateDetail = lazy(() => import('@/pages/estimates/EstimateDetail'));
const ProposalPage = lazy(() => import('@/pages/estimates/ProposalPage'));
const Jobs = lazy(() => import('@/pages/jobs/Jobs'));
const JobNew = lazy(() => import('@/pages/jobs/JobNew'));
const JobDetail = lazy(() => import('@/pages/jobs/JobDetail'));
const Tasks = lazy(() => import('@/pages/tasks/Tasks'));
const Schedule = lazy(() => import('@/pages/schedule/Schedule'));
const FieldApp = lazy(() => import('@/pages/field/FieldApp'));
const FieldHub = lazy(() => import('@/pages/field/FieldHub'));
const ChangeOrders = lazy(() => import('@/pages/changeorders/ChangeOrders'));
const ChangeOrderForm = lazy(() => import('@/pages/changeorders/ChangeOrderForm'));
const ChangeOrderDetail = lazy(() => import('@/pages/changeorders/ChangeOrderDetail'));
const Time = lazy(() => import('@/pages/time/Time'));
const TimeDetail = lazy(() => import('@/pages/time/TimeDetail'));
const Questions = lazy(() => import('@/pages/field/Questions'));
const Reconcile = lazy(() => import('@/pages/billing/Reconcile'));
const Payroll = lazy(() => import('@/pages/time/Payroll'));
const Service = lazy(() => import('@/pages/service/Service'));
const ServiceCallDetail = lazy(() => import('@/pages/service/ServiceCallDetail'));
const Billing = lazy(() => import('@/pages/billing/Billing'));
const InvoiceNew = lazy(() => import('@/pages/billing/InvoiceNew'));
const InvoiceDetail = lazy(() => import('@/pages/billing/InvoiceDetail'));
const PayAppDetail = lazy(() => import('@/pages/billing/PayAppDetail'));
const Purchasing = lazy(() => import('@/pages/purchasing/Purchasing'));
const PONew = lazy(() => import('@/pages/purchasing/PONew'));
const PODetail = lazy(() => import('@/pages/purchasing/PODetail'));
const TMDetail = lazy(() => import('@/pages/field/TMTicket'));
const TMNew = lazy(() => import('@/pages/field/TMTicket').then((m) => ({ default: m.TMNew })));
const Commodities = lazy(() => import('@/pages/commodities/Commodities'));
const Tools = lazy(() => import('@/pages/tools/Tools'));
const ToolPage = lazy(() => import('@/pages/tools/ToolPage'));
const Team = lazy(() => import('@/pages/team/Team'));
const Documents = lazy(() => import('@/pages/documents/Documents'));
const Settings = lazy(() => import('@/pages/settings/Settings'));
const Profile = lazy(() => import('@/pages/settings/Profile'));
const Notifications = lazy(() => import('@/pages/notifications/Notifications'));

function RequireAuth({ children }: { children: JSX.Element }) {
  const { data, isLoading, error, refetch } = useAccount();
  const loc = useLocation();
  if (isLoading) return <Spinner />;
  // The server is restarting or unreachable (not "signed out"): keep the person here instead of sending them to sign in.
  const status = (error as { status?: number } | null)?.status;
  if (!data && error && (!status || status >= 500)) {
    return <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 16 }}><div className="card" style={{ maxWidth: 440, padding: 24, textAlign: 'center' }}><h2 style={{ marginTop: 0 }}>Reconnecting…</h2><p className="muted">Breeze is busy for a moment.</p><button className="btn btn-primary" onClick={() => refetch()}>Try again</button></div></div>;
  }
  // A logged-out visitor landing on the root URL sees the plans/signup page first;
  // a session that expired mid-use still goes to login and returns to where it was.
  if (!data) {
    return loc.pathname === '/'
      ? <Navigate to="/signup" replace />
      : <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  }
  return children;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={import.meta.env.VITE_SIGNUP === 'off' ? <Navigate to="/login" replace /> : <Signup />} />
      <Route path="/accept-invite" element={<AcceptInvite />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route element={<RequireAuth><AppLayout /></RequireAuth>}>
        <Route index element={<Dashboard />} />
        <Route path="clients" element={<Clients />} />
        <Route path="clients/:id" element={<ClientDetail />} />
        <Route path="projects" element={<Projects />} />
        <Route path="projects/:id" element={<ProjectDetail />} />
        <Route path="takeoffs" element={<Takeoffs />} />
        <Route path="takeoffs/:id" element={<TakeoffDetail />} />
        <Route path="takeoffs/:id/review" element={<TakeoffViewer />} />
        <Route path="takeoffs/:id/measure" element={<PdfMeasure />} />
        <Route path="takeoffs/:id/circuits" element={<CircuitsPage />} />
        <Route path="takeoffs/:id/compare" element={<RevisionCompare />} />
        <Route path="takeoffs/:id/print" element={<PrintPlans />} />
        <Route path="estimates" element={<Estimates />} />
        <Route path="estimates/:id" element={<EstimateDetail />} />
        <Route path="estimates/:id/proposal" element={<ProposalPage />} />
        <Route path="jobs" element={<Jobs />} />
        <Route path="jobs/new" element={<JobNew />} />
        <Route path="jobs/:id" element={<JobDetail />} />
        <Route path="tasks" element={<Tasks />} />
        <Route path="schedule" element={<Schedule />} />
        <Route path="field" element={<FieldHub />} />
        <Route path="field/preview" element={<FieldApp />} />
        <Route path="crew" element={<Navigate to="/field" replace />} />
        <Route path="change-orders" element={<ChangeOrders />} />
        <Route path="change-orders/new" element={<ChangeOrderForm />} />
        <Route path="change-orders/:id" element={<ChangeOrderDetail />} />
        <Route path="change-orders/:id/edit" element={<ChangeOrderForm />} />
        <Route path="time" element={<Time />} />
        <Route path="time/payroll" element={<Payroll />} />
        <Route path="questions" element={<Questions />} />
        <Route path="service" element={<Service />} />
        <Route path="service/:id" element={<ServiceCallDetail />} />
        <Route path="time/:id" element={<TimeDetail />} />
        <Route path="billing" element={<Billing />} />
        <Route path="billing/new" element={<InvoiceNew />} />
        <Route path="billing/reconcile" element={<Reconcile />} />
        <Route path="billing/payapps/:id" element={<PayAppDetail />} />
        <Route path="billing/:id" element={<InvoiceDetail />} />
        <Route path="purchasing" element={<Purchasing />} />
        <Route path="purchasing/new" element={<PONew />} />
        <Route path="purchasing/:id" element={<PODetail />} />
        <Route path="tm/new" element={<TMNew />} />
        <Route path="tm/:id" element={<TMDetail />} />
        <Route path="commodities" element={<Commodities />} />
        <Route path="tools" element={<Tools />} />
        <Route path="tools/:key" element={<ToolPage />} />
        <Route path="documents" element={<Documents />} />
        <Route path="team" element={<Team />} />
        <Route path="settings" element={<Settings />} />
        <Route path="profile" element={<Profile />} />
        <Route path="notifications" element={<Notifications />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
