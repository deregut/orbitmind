import { useEffect, useState, type ReactNode } from "react";
import { Routes, Route, Navigate, NavLink, useNavigate, useLocation } from "react-router-dom";
import { api, getAuthStatus, getSettings, setUnauthorizedHandler } from "./lib/client";
import { t, applyLocale, LOCALE_CHANGE_EVENT } from "./lib/i18n";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { ChatPage } from "./pages/ChatPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ProjectFilesPage } from "./pages/ProjectsPage";
import { KnowledgeBasePage } from "./pages/KnowledgeBasePage";
import { MemoryPage } from "./pages/MemoryPage";
import { SkillsPage } from "./pages/SkillsPage";
import { McpPage } from "./pages/McpPage";
import { ConsolePage } from "./pages/ConsolePage";
import { SchedulesPage } from "./pages/SchedulesPage";
import { UsagePage } from "./pages/UsagePage";
import { ManagementPage } from "./pages/ManagementPage";
import { SettingsPage } from "./pages/SettingsPage";
import { GroupChatPage } from "./pages/GroupChatPage";
import { startPythonRunner } from "./lib/python";

const NAV = [
  { to: "/chat", key: "nav.chat" },
  { to: "/groups", key: "nav.groups" },
  { to: "/projects", key: "nav.projects" },
  { to: "/kb", key: "nav.knowledge" },
  { to: "/memory", key: "nav.memory" },
  { to: "/skills", key: "nav.skills" },
  { to: "/mcp", key: "nav.mcp" },
  { to: "/console", key: "nav.console" },
  { to: "/schedules", key: "nav.schedules" },
  { to: "/usage", key: "nav.usage" },
  { to: "/settings", key: "nav.settings" },
  { to: "/admin", key: "nav.admin" },
];

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [setup, setSetup] = useState<boolean | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  // Bumped when the locale changes so every t() string re-renders.
  const [, setLocaleTick] = useState(0);
  const location = useLocation();
  useEffect(() => setNavOpen(false), [location.pathname]);
  useEffect(() => {
    const onLocale = () => setLocaleTick((n) => n + 1);
    window.addEventListener(LOCALE_CHANGE_EVENT, onLocale);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, onLocale);
  }, []);
  // The persisted language setting drives the UI (unknown codes → English).
  useEffect(() => {
    if (authed) getSettings().then((s) => applyLocale(s?.locale)).catch(() => {});
  }, [authed]);

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthed(false));
    (async () => {
      try {
        const s = await getAuthStatus();
        setSetup(s.setup);
        setAuthed(s.authed);
      } catch {
        setSetup(true);
        setAuthed(false);
      }
    })();
  }, []);

  useEffect(() => (authed ? startPythonRunner() : undefined), [authed]);

  if (authed === null) return <Splash />;
  if (!authed) return <AuthGate onDone={() => { setSetup(true); setAuthed(true); }} setup={!setup} />;

  return (
    <div className="flex h-[100dvh]">
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
      <div className="flex-1 min-w-0 flex flex-col">
      {/* phone: top bar with the menu button; the sidebar slides in */}
      <div className="md:hidden flex items-center gap-2 h-12 px-3 border-b border-ink-700 bg-ink-900/80 shrink-0">
        <button aria-label="Menu" className="w-9 h-9 -ml-1 flex items-center justify-center rounded-lg text-slate-300 hover:bg-ink-800" onClick={() => setNavOpen(true)}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3 5h14M3 10h14M3 15h14" /></svg>
        </button>
        <img src="/icon.svg" className="w-6 h-6" alt="" />
        <span className="font-semibold text-slate-100 text-sm">{t("app.name")}</span>
      </div>
      <main className="flex-1 overflow-y-auto min-w-0">
        <Routes>
          <Route path="/" element={<Navigate to="/chat" replace />} />
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/chat/:id" element={<ChatPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:id/files" element={<ProjectFilesPage />} />
          <Route path="/kb" element={<KnowledgeBasePage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="/skills" element={<SkillsPage />} />
          <Route path="/mcp" element={<McpPage />} />
          <Route path="/console" element={<ConsolePage />} />
          <Route path="/schedules" element={<SchedulesPage />} />
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/admin" element={<ManagementPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/groups" element={<GroupChatPage />} />
          <Route path="/groups/:id" element={<GroupChatPage />} />
          <Route path="*" element={<Navigate to="/chat" replace />} />
        </Routes>
      </main>
      </div>
    </div>
  );
}

function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <>
    {open && <div className="md:hidden fixed inset-0 z-40 bg-black/50" onClick={onClose} />}
    <aside className={`w-60 md:w-52 shrink-0 border-r border-ink-700 bg-ink-900 md:bg-ink-900/50 flex flex-col
      fixed md:static inset-y-0 left-0 z-50 transition-transform duration-200 ${open ? "translate-x-0" : "-translate-x-full"} md:translate-x-0`}>
      <button
        className="flex items-center gap-2 px-4 py-4 border-b border-ink-700 text-left"
        onClick={() => navigate("/chat")}
      >
        <img src="/icon.svg" className="w-7 h-7" alt="" />
        <span className="font-semibold text-slate-100">{t("app.name")}</span>
      </button>
      <nav className="flex-1 overflow-y-auto py-2">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            className={({ isActive }) =>
              `block px-4 py-1.5 text-sm transition-colors ${
                isActive
                  ? "text-accent-300 bg-ink-800 border-l-2 border-accent"
                  : "text-slate-400 hover:text-slate-200 hover:bg-ink-800/60"
              }`
            }
          >
            {t(n.key)}
          </NavLink>
        ))}
      </nav>
      <div className="p-3 border-t border-ink-700">
        <Button
          variant="ghost"
          size="sm"
          className="w-full"
          onClick={async () => {
            await api.post("/api/auth/logout");
            window.location.reload();
          }}
        >
          {t("common.signOut")}
        </Button>
      </div>
    </aside>
    </>
  );
}

function Splash() {
  return (
    <div className="h-screen flex items-center justify-center">
      <div className="flex items-center gap-3">
        <img src="/icon.svg" className="w-10 h-10 animate-spin-slow" alt="" />
        <span className="text-lg font-semibold">{t("app.name")}</span>
      </div>
    </div>
  );
}

function AuthGate({ onDone, setup }: { onDone: () => void; setup: boolean }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setErr("");
    if (!password) return setErr(t("auth.require"));
    if (setup && password.length < 10) return setErr(t("auth.passwordTooShort"));
    if (setup && password !== confirm) return setErr(t("auth.passwordsMismatch"));
    setBusy(true);
    try {
      if (setup) {
        await api.post("/api/auth/setup", { password });
      } else {
        await api.post("/api/auth/login", { password });
      }
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-screen flex items-center justify-center">
      <form
        className="w-full max-w-sm rounded-xl border border-ink-700 bg-ink-900/50 p-6 space-y-4"
        onSubmit={(e) => { e.preventDefault(); submit(); }}
      >
        <div className="text-center space-y-1">
          <img src="/icon.svg" className="w-10 h-10 mx-auto" alt="" />
          <h1 className="text-lg font-semibold">{t("app.name")}</h1>
          <p className="text-sm text-slate-400">{setup ? t("auth.setupBody") : t("auth.signIn")}</p>
        </div>
        <Input type="password" placeholder={setup ? t("auth.password") : t("auth.password")} value={password} onChange={(e) => setPassword(e.target.value)} />
        {setup && (
          <Input type="password" placeholder={t("auth.confirmPassword")} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        )}
        {err && <p className="text-sm text-red-400">{err}</p>}
        <Button variant="accent" className="w-full" loading={busy}>
          {setup ? t("auth.setupTitle") : t("auth.signIn")}
        </Button>
      </form>
    </div>
  );
}
