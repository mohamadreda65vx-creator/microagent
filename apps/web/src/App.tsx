import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell';
import { RequireAuth, RequirePermission } from './components/layout/guards';
import { NAV } from './components/layout/nav';
import Landing from './pages/Landing';
import { AcceptInvite, ForgotPassword, Login, ResetPassword, Signup } from './pages/auth/AuthPages';
import Companies from './pages/admin/Companies';
import AiEmployees from './pages/app/AiEmployees';
import EmployeeEditor from './pages/app/EmployeeEditor';
import Inbox from './pages/app/Inbox';
import Customers from './pages/app/Customers';
import Campaigns from './pages/app/Campaigns';
import Channels from './pages/app/Channels';
import Activity from './pages/app/Activity';
import Knowledge from './pages/app/Knowledge';
import Comments from './pages/app/Comments';
import Teach from './pages/app/Teach';
import Overview from './pages/app/Overview';
import Planned from './pages/app/Planned';
import Followups from './pages/app/Followups';
import Settings from './pages/app/Settings';
import Team from './pages/app/Team';
import Workflows from './pages/app/Workflows';
import AdminDashboard from './pages/admin/Dashboard';
import AdminBackup from './pages/admin/Backup';
import Restore from './pages/Restore';
import VoiceDemo from './pages/VoiceDemo';
import Performance from './pages/app/Performance';

function NotFound() {
  return (
    <div className="grid min-h-dvh place-items-center px-4 text-center">
      <div>
        <p className="font-display text-6xl font-semibold text-burgundy-700">404</p>
        <p className="mt-3 text-mist-600">This page doesn’t exist.</p>
        <a href="/" className="mt-5 inline-block font-medium text-burgundy-700 hover:underline">Back to home</a>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login />} />
      <Route path="/restore" element={<Restore />} />
      <Route path="/voice-demo" element={<VoiceDemo />} />
      <Route path="/signup" element={<Signup />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/accept-invite" element={<AcceptInvite />} />

      {/* Business workspace */}
      <Route element={<RequireAuth roles="tenant" />}>
        <Route path="/app" element={<AppShell />}>
          <Route index element={<Overview />} />
          <Route path="ai-employees" element={<RequirePermission permission="ai_employees:read"><AiEmployees /></RequirePermission>} />
 <Route path="ai-employees/:id" element={<RequirePermission permission="ai_employees:read"><EmployeeEditor /></RequirePermission>} />
          <Route path="team" element={<RequirePermission permission="team:read"><Team /></RequirePermission>} />
          <Route path="settings" element={<RequirePermission permission="settings:read"><Settings /></RequirePermission>} />
          <Route path="knowledge" element={<RequirePermission permission="knowledge:read"><Knowledge /></RequirePermission>} />
          <Route path="teach" element={<RequirePermission permission="rules:read"><Teach /></RequirePermission>} />
          <Route path="activity" element={<RequirePermission permission="approvals:read"><Activity /></RequirePermission>} />
          <Route path="comments" element={<RequirePermission permission="channels:read"><Comments /></RequirePermission>} />
          <Route path="channels" element={<RequirePermission permission="channels:read"><Channels /></RequirePermission>} />
          <Route path="inbox/:platform" element={<RequirePermission permission="conversations:read"><Inbox /></RequirePermission>} />
          <Route path="followups" element={<RequirePermission permission="conversations:read"><Followups /></RequirePermission>} />
          <Route path="customers" element={<RequirePermission permission="customers:read"><Customers /></RequirePermission>} />
          <Route path="campaigns/*" element={<RequirePermission permission="campaigns:read"><Campaigns /></RequirePermission>} />
          <Route path="conversations" element={<Navigate to="/app/inbox/whatsapp" replace />} />
          <Route path="workflows/*" element={<RequirePermission permission="workflows:read"><Workflows /></RequirePermission>} />
          <Route path="performance" element={<RequirePermission permission="overview:read"><Performance /></RequirePermission>} />
          {NAV.filter((n) => n.planned && !['/app/conversations', '/app/workflows'].includes(n.to)).map((n) => (
            <Route key={n.to} path={n.to.replace('/app/', '')} element={<Planned />} />
          ))}
          <Route path="*" element={<Navigate to="/app" replace />} />
        </Route>
      </Route>

      {/* Platform admin */}
      <Route element={<RequireAuth roles="platform" />}>
        <Route path="/admin" element={<AppShell />}>
          <Route index element={<AdminDashboard />} />
          <Route path="companies" element={<Companies />} />
          <Route path="backup" element={<AdminBackup />} />
          <Route path="*" element={<Navigate to="/admin" replace />} />
        </Route>
      </Route>

      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
