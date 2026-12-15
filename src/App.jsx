import { Suspense, lazy, useEffect, useState } from "react";
import { api, apiPut } from "./lib/api";
import { clearAllAuth, getSession, setSession } from "./lib/storage";
import { ROLE_LABELS } from "./lib/constants";
import NotificationCenter from "./components/NotificationCenter";
import CommandPalette from "./components/CommandPalette";
import PushNotificationPrompt from "./components/PushNotificationPrompt";
import { NAVIGATION_EVENT, createNavigationIntent } from "./lib/navigation";

const AuthPage = lazy(() => import("./pages/AuthPage"));
const StudentApp = lazy(() => import("./pages/StudentApp"));
const SchoolDashboard = lazy(() => import("./pages/SchoolDashboard"));
const ParentDashboard = lazy(() => import("./pages/ParentDashboard"));
const AdminDashboard = lazy(() => import("./pages/AdminDashboard"));
const AccountModal = lazy(() => import("./components/AccountModal"));

const SHELL_SUBTITLES = {
  student: "Know what needs attention next and keep momentum visible.",
  parent: "See warning signs early and step in before a child slips.",
  school: "Improve outcomes and fee collection with less operational chaos.",
  state: "Spot school and LGA risk before weak performance spreads.",
  federal: "See intervention needs across states before failure compounds.",
  admin: "Manage platform access, keys, and oversight from one place.",
};

const SHELL_SUMMARIES = {
  student:
    "Keep the next task, course checkpoint, fee item, and collaboration signal in one workflow so follow-through is easier.",
  parent:
    "Follow linked child progress, get early context around slippage, and leave support notes without losing the academic picture.",
  school:
    "Keep teaching operations, assignments, communication, and revenue collection connected so teams can move faster with less confusion.",
  state:
    "Track school performance, engagement, and emerging pressure points across your state without losing the local context needed for action.",
  federal:
    "Compare state-level signals, surface weak spots early, and keep intervention planning connected to what is happening on the ground.",
  admin:
    "Control signup keys, monitor accounts, review audit logs and keep the platform secure without editing config files.",
};

const SHELL_HEADLINES = {
  student: "See what to do next and stay on track.",
  parent: "Catch slippage early and act while it is still fixable.",
  school: "Run academics and revenue from one cleaner control surface.",
  state: "Find intervention needs before school-level problems spread.",
  federal: "See where national intervention is needed before failure scales.",
  admin: "Operate the platform with confidence.",
};

const SHELL_FOCUS_AREAS = {
  student: ["Next actions", "Deadline risk", "Progress signals"],
  parent: ["Early warnings", "Child progress", "Support actions"],
  school: ["Student outcomes", "Revenue flow", "Operational clarity"],
  state: ["School risk", "LGA hotspots", "Intervention queue"],
  federal: ["National signals", "State comparison", "Intervention priorities"],
  admin: ["Signup keys", "User access", "Audit log"],
};

function WorkspaceFallback({ title = "Loading workspace", message }) {
  return (
    <div className="main">
      <div className="empty">
        <div className="empty-icon">...</div>
        <h3>{title}</h3>
        <p>{message || "StudyFlow is preparing the next workspace."}</p>
      </div>
    </div>
  );
}

// This is the "traffic controller" of the frontend.
// It decides:
// 1) who is logged in,
// 2) which dashboard to show,
// 3) when account/profile helpers should appear.
export default function App() {
  // "user" is the current person using the app.
  const [user, setUser] = useState(() => getSession());
  // While true, we show a loading screen until session check is done.
  const [checkingSession, setCheckingSession] = useState(true);
  // Opens/closes the account settings popup.
  const [showAccountModal, setShowAccountModal] = useState(false);
  // Tracks save state/error when account settings are updated.
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState("");
  // Student-only helper banner to finish profile details.
  const [showProfilePrompt, setShowProfilePrompt] = useState(false);
  const [navRoute, setNavRoute] = useState(null);
  const [notificationSummary, setNotificationSummary] = useState({
    unreadCount: 0,
    byModule: {
      tasks: 0,
      courses: 0,
      collab: 0,
      fees: 0,
      market: 0,
      other: 0,
    },
  });

  function ensureUiInteractive() {
    // Defensive unlock: keep app clickable if a stale modal/body state leaks in.
    const root = document.getElementById("root");
    const html = document.documentElement;
    const body = document.body;
    const overlays = Array.from(document.querySelectorAll(".modal-overlay"));
    const clickGuarded = Array.from(
      document.querySelectorAll("[data-click-guard-disabled='true']")
    );

    [body, html, root].forEach((node) => {
      if (!node) return;
      node.style.pointerEvents = "auto";
      node.removeAttribute("inert");
    });

    overlays.forEach((overlay) => {
      const modal = overlay.querySelector(".modal");
      if (!modal) {
        overlay.remove();
        return;
      }
      const modalStyle = window.getComputedStyle(modal);
      const rect = modal.getBoundingClientRect();
      const hidden =
        modalStyle.display === "none" ||
        modalStyle.visibility === "hidden" ||
        rect.width <= 0 ||
        rect.height <= 0;
      if (hidden) overlay.remove();
    });

    if (!document.querySelector(".modal-overlay") && body.style.overflow === "hidden") {
      body.style.overflow = "";
    }

    // Restore any elements that were previously disabled by older click-guard logic.
    clickGuarded.forEach((node) => {
      node.style.pointerEvents = "";
      node.removeAttribute("data-click-guard-disabled");
    });
  }

  // We use this small checker to know if student biodata is complete.
  function isStudentProfileIncomplete(nextUser) {
    if (!nextUser || nextUser.role !== "student") return false;
    const hasBio = String(nextUser.bio || "").trim().length > 0;
    const hasPhone = String(nextUser.phone || "").trim().length > 0;
    const hasDob = String(nextUser.dateOfBirth || "").trim().length > 0;
    return !(
      hasBio &&
      hasPhone &&
      hasDob
    );
  }

  useEffect(() => {
    // Keep interactivity healthy after auth transitions and during long-lived sessions.
    ensureUiInteractive();
    document.body.setAttribute("data-app-ready", "true");

    const timer = window.setInterval(ensureUiInteractive, 500);
    window.addEventListener("focus", ensureUiInteractive);
    document.addEventListener("visibilitychange", ensureUiInteractive);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", ensureUiInteractive);
      document.removeEventListener("visibilitychange", ensureUiInteractive);
      document.body.removeAttribute("data-app-ready");
    };
  }, [user, checkingSession]);

  useEffect(() => {
    // On app start, ask backend "who am I?" if local session exists.
    let active = true;

    async function verify() {
      if (!getSession()) {
        if (active) setCheckingSession(false);
        return;
      }

      try {
        const data = await api("/me", { method: "GET", timeoutMs: 8000 });
        if (!active) return;
        // Backend is source of truth for freshest user profile.
        setUser(data.user);
      } catch {
        // If session is bad/expired, clear local auth and go to login screen.
        clearAllAuth();
        if (active) setUser(null);
      } finally {
        if (active) setCheckingSession(false);
      }
    }

    verify();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    // Show biodata reminder only when needed.
    if (!user) {
      setShowProfilePrompt(false);
      setShowAccountModal(false);
      setAccountError("");
      setNavRoute(null);
      return;
    }
    setShowProfilePrompt(isStudentProfileIncomplete(user));
  }, [user]);

  useEffect(() => {
    function handleNavigationEvent(event) {
      if (!event?.detail) return;
      setNavRoute(event.detail);
    }

    window.addEventListener(NAVIGATION_EVENT, handleNavigationEvent);
    return () => window.removeEventListener(NAVIGATION_EVENT, handleNavigationEvent);
  }, []);

  useEffect(() => {
    if (!navRoute?.ts) return;
    if (navRoute.action === "open_account_profile") {
      setAccountError("");
      setShowAccountModal(true);
    }
  }, [navRoute]);

  function handleLogout() {
    // Clear token/session and return to auth page.
    clearAllAuth();
    setShowAccountModal(false);
    setAccountError("");
    setNavRoute(null);
    setUser(null);
  }

  async function handleAccountSave(payload) {
    // Save profile changes to backend, then refresh local session copy.
    try {
      setAccountError("");
      setAccountBusy(true);
      const data = await apiPut("/me", payload);
      setSession(data.user);
      setUser(data.user);
      setShowAccountModal(false);
      setShowProfilePrompt(isStudentProfileIncomplete(data.user));
    } catch (err) {
      setAccountError(err.message || "Failed to update account");
    } finally {
      setAccountBusy(false);
    }
  }

  if (checkingSession) {
    // Friendly loading shell while auth/session bootstraps.
    return (
      <div className="loading-screen">
        <div style={{ textAlign: "center" }}>
          <div className="loading-spinner" style={{ margin: "0 auto 1rem" }} />
          <p style={{ color: "var(--muted)", fontSize: "0.9rem" }}>
            Connecting to StudyFlow backend...
          </p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <Suspense
        fallback={
          <div className="loading-screen">
            <div className="loading-spinner" />
          </div>
        }
      >
        <AuthPage onLogin={setUser} />
      </Suspense>
    );
  }

  function handleNavigate(route) {
    const next = createNavigationIntent(route);
    setNavRoute(next);
    return next;
  }

  // One app, role-led dashboard experiences.
  const isStudent = user.role === "student";
  const isParent = user.role === "parent";
  const isAdmin = user.role === "admin";
  const roleLabel = ROLE_LABELS[user.role] || "User";
  const shellSubtitle = SHELL_SUBTITLES[user.role] || "StudyFlow workspace";
  const shellSummary = SHELL_SUMMARIES[user.role] || "StudyFlow workspace";
  const shellHeadline = SHELL_HEADLINES[user.role] || "Operate StudyFlow from one place.";
  const shellFocus = SHELL_FOCUS_AREAS[user.role] || [];
  const scopeLabel =
    user.schoolName ||
    user.lgaName ||
    user.stateName ||
    user.location ||
    user.email;
  const todayLabel = new Date().toLocaleDateString("en-NG", {
    weekday: "short",
    month: "long",
    day: "numeric",
  });

  return (
    <div className="app-shell">
      <nav className="topnav">
        <div className="nav-brand">
          <div className="nav-brand-topline">
            <div className="nav-logo">StudyFlow</div>
            <span className="nav-logo-badge">MVP</span>
          </div>
          <div className="nav-subtitle">{shellSubtitle}</div>
        </div>

        <div className="nav-user">
          <div className="nav-user-copy">
            <div className="nav-name">{user.name}</div>
            <div className="nav-context">{scopeLabel}</div>
          </div>

          <div
            className={`avatar ${
              isStudent ? "avatar-student" : "avatar-school"
            }`}
          >
            {user.avatarUrl ? (
              <img src={user.avatarUrl} alt={user.name} className="avatar-img" />
            ) : (
              (user.name?.[0] || "?").toUpperCase()
            )}
          </div>

          <span
            className={`role-badge ${
              isStudent ? "role-badge-student" : "role-badge-school"
            }`}
          >
            {roleLabel}
          </span>

          <CommandPalette user={user} onNavigate={handleNavigate} />
          <NotificationCenter
            onNavigate={handleNavigate}
            onSummaryChange={setNotificationSummary}
          />
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setAccountError("");
              setShowAccountModal(true);
            }}
          >
            Account
          </button>
          <button className="btn btn-ghost btn-sm" onClick={handleLogout}>
            Sign Out
          </button>
        </div>
      </nav>

      <div className="app-body">
        <section className="shell-banner">
          <div className="shell-banner-copy">
            <div className="shell-kicker">{roleLabel} Workspace</div>
            <h1>{shellHeadline}</h1>
            <p>{shellSummary}</p>
            {shellFocus.length ? (
              <div className="shell-focus-list" aria-label={`${roleLabel} priorities`}>
                {shellFocus.map((entry) => (
                  <span key={entry} className="shell-focus-chip">
                    {entry}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          <div className="shell-banner-meta">
            <div className="shell-meta-card">
              <span className="shell-meta-label">Current scope</span>
              <strong>{scopeLabel}</strong>
            </div>
            <div className="shell-meta-card">
              <span className="shell-meta-label">Today</span>
              <strong>{todayLabel}</strong>
            </div>
          </div>
        </section>

        {showProfilePrompt && (
          <div className="profile-prompt">
            <strong>Complete your biodata.</strong> Add your bio, phone, and date of
            birth so StudyFlow can personalize your student experience.
            <button
              className="btn btn-primary btn-sm"
              onClick={() => {
                setAccountError("");
                setShowAccountModal(true);
              }}
            >
              Update Biodata
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setShowProfilePrompt(false)}
            >
              Later
            </button>
          </div>
        )}

        <PushNotificationPrompt />

        <Suspense
          fallback={
            <WorkspaceFallback
              title="Loading your workspace"
              message="StudyFlow is opening the role experience that matches this account."
            />
          }
        >
          {isStudent ? (
            <StudentApp
              user={user}
              navRoute={navRoute}
              onNavigate={handleNavigate}
              notificationSummary={notificationSummary}
            />
          ) : isParent ? (
            <ParentDashboard
              user={user}
              navRoute={navRoute}
              onNavigate={handleNavigate}
            />
          ) : isAdmin ? (
            <AdminDashboard
              user={user}
              navRoute={navRoute}
              onNavigate={handleNavigate}
            />
          ) : (
            <SchoolDashboard
              user={user}
              navRoute={navRoute}
              onNavigate={handleNavigate}
              notificationSummary={notificationSummary}
            />
          )}
        </Suspense>
      </div>

      {showAccountModal && (
        <Suspense fallback={null}>
          <AccountModal
            user={user}
            busy={accountBusy}
            error={accountError}
            onSave={handleAccountSave}
            onClose={() => {
              setAccountError("");
              setShowAccountModal(false);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
