import { useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost, setToken } from "../lib/api";
import { PARENT_RELATIONSHIP_OPTIONS, ROLE_LABELS } from "../lib/constants";
import {
  NIGERIA_STATES,
  buildStateLgaIndex,
  getLgaOptionsForState,
} from "../lib/locationData";
import { setSession } from "../lib/storage";
import {
  authenticateWithFingerprint,
  hasRegisteredCredential,
  isWebAuthnAvailable,
  registerFingerprintCredential,
  rememberCredentialEmail,
} from "../lib/webAuthn";

const roleOptions = [
  { id: "student", label: ROLE_LABELS.student },
  { id: "parent", label: ROLE_LABELS.parent },
  { id: "school", label: ROLE_LABELS.school },
  { id: "state", label: ROLE_LABELS.state },
  { id: "federal", label: ROLE_LABELS.federal },
];

const AUTH_MODE_META = {
  login: {
    eyebrow: "Resume your workspace",
    description:
      "Return to the same role-aware workspace with the right priorities, alerts, and next actions already in context.",
    spotlight: [
      "The next task, risk, or payment item stays visible",
      "Role permissions and context come back exactly where you left them",
      "Alerts, receipts, reviews, and collaboration stay connected",
    ],
  },
  register: {
    eyebrow: "Choose the right role path",
    description:
      "Start with the role that matches your job in the education system so StudyFlow can optimize the product around outcomes, not menus.",
    spotlight: [
      "Students see what to do next and how they are tracking",
      "Parents get early visibility and a clearer support path",
      "Schools and ministries get intervention and operations visibility",
    ],
  },
  forgot: {
    eyebrow: "Recover access safely",
    description:
      "Generate a reset token, set a new password, and return without losing the role-specific context that drives your workspace.",
    spotlight: [
      "Recover the account tied to your workflow",
      "Keep the same scope, permissions, and linked context",
      "Return without rebuilding your setup or visibility",
    ],
  },
};

const PLATFORM_MODULES = [
  {
    icon: "📝",
    title: "Tasks & Assignments",
    description: "Assign, submit, and grade work in one continuous workflow with deadline warnings.",
  },
  {
    icon: "💳",
    title: "Fees & Bill Payments",
    description: "Create fee plans, issue invoices, and collect payments online via Paystack or manual confirmation.",
  },
  {
    icon: "📈",
    title: "Progress Tracking",
    description: "Follow student performance, course progress, and completion rates without digging through paperwork.",
  },
  {
    icon: "🎥",
    title: "Collaboration Hub",
    description: "Run meetings, share action items, and keep teachers, students, and parents aligned.",
  },
  {
    icon: "💬",
    title: "Community Chats",
    description: "Structured school-wide and class-level conversations that replace scattered WhatsApp threads.",
  },
  {
    icon: "📊",
    title: "Oversight Dashboards",
    description: "Schools, state ministries, and federal coordinators see live signals and intervene early.",
  },
];

const PROBLEM_CARDS = [
  {
    icon: "😵‍💫",
    title: "Operations are scattered",
    line: "Assignments, fees, meetings, and messages live in different apps, notebooks, and chats.",
  },
  {
    icon: "💸",
    title: "Revenue collection is slow",
    line: "Schools chase fees manually. Parents don’t know what they owe. Receipts get lost.",
  },
  {
    icon: "⏳",
    title: "Progress is invisible",
    line: "Parents and ministries only see results after it is too late to help.",
  },
  {
    icon: "🚨",
    title: "Collaboration is noisy",
    line: "Meetings, reminders, and follow-ups happen across WhatsApp, email, and phone calls.",
  },
];

const HOW_IT_WORKS = [
  {
    step: "1",
    icon: "🏫",
    title: "School sets up",
    description: "Register classes, fee plans, and staff. Invite teachers, students, and parents.",
  },
  {
    step: "2",
    icon: "⚡",
    title: "Daily work flows",
    description: "Assignments go out, fees get billed, and progress is tracked automatically.",
  },
  {
    step: "3",
    icon: "🎯",
    title: "Everyone acts early",
    description: "Parents support, schools collect, and ministries intervene before small issues grow.",
  },
];

const BEFORE_AFTER = [
  { before: "Lost homework in WhatsApp threads", after: "Clear task lists with deadlines and submissions" },
  { before: "Paper fee receipts and unclear balances", after: "Online invoices, Paystack payments, and instant receipts" },
  { before: "Reports compiled manually for ministries", after: "Live dashboards across schools, LGAs, and states" },
  { before: "Scattered meeting notes and follow-ups", after: "One collaboration hub for classes and staff" },
];

const ROLE_TEASERS = [
  { role: "student", icon: "🎓", label: "Students", line: "Never miss an assignment, deadline, or fee notice again." },
  { role: "parent", icon: "👨‍👩‍👧", label: "Parents", line: "See progress, fees, and school updates in one place." },
  { role: "school", icon: "🏫", label: "Schools", line: "Run academics, payments, communication, and reporting from one surface." },
  { role: "state", icon: "🏛️", label: "State Ministries", line: "Spot weak schools and LGA pressure points before they spread." },
  { role: "federal", icon: "🇳🇬", label: "Federal", line: "Compare state signals and coordinate national education action." },
];

const TESTIMONIALS = [
  {
    quote: "We stopped chasing parents for fees. Invoices go out, they pay online, and the receipt is instant.",
    name: "Principal Bello",
    role: "school",
  },
  {
    quote: "I can see my daughter’s tasks, fees, and progress without waiting for a parent-teacher meeting.",
    name: "Mrs. Okafor",
    role: "parent",
  },
  {
    quote: "For the first time we have live data across schools in our state instead of quarterly paper reports.",
    name: "Director of Education",
    role: "state",
  },
];

const STATS = [
  { value: "6", label: "integrated modules" },
  { value: "37", label: "Nigerian states covered" },
  { value: "5", label: "role-based workspaces" },
  { value: "24/7", label: "visibility for everyone" },
];

const ROLE_GUIDES = {
  student: {
    title: "Student command center",
    summary:
      "Start with a workspace that makes the next task, deadline risk, progress signal, and fee item obvious at a glance.",
    valuePoints: ["Next actions", "Deadline risk", "Progress clarity"],
    requirements: ["Select your school", "Use your real student email", "Add grade or class if available"],
  },
  parent: {
    title: "Parent oversight workspace",
    summary:
      "Get early visibility when your child is slipping and a direct way to leave support that stays close to the student workflow.",
    valuePoints: ["Early warnings", "Child progress", "Support actions"],
    requirements: ["Choose relationship type", "Enter your state and LGA", "Child link can be added now or later"],
  },
  school: {
    title: "School operations surface",
    summary:
      "Improve outcomes and collect revenue with less chaos by keeping assignments, fees, courses, and communication in one operational surface.",
    valuePoints: ["Outcomes", "Revenue flow", "Operational clarity"],
    requirements: ["Provide school name", "Choose state and LGA", "Enter the school signup key"],
  },
  state: {
    title: "State governance view",
    summary:
      "Spot weak schools, LGA pressure points, and intervention needs across your state before performance deterioration spreads.",
    valuePoints: ["Risk visibility", "LGA hotspots", "Intervention queue"],
    requirements: ["Choose your state", "Use the ministry signup key", "Continue into review and scorecards"],
  },
  federal: {
    title: "Federal coordination workspace",
    summary:
      "See where intervention is needed across states before failure compounds, while keeping the national picture tied to local execution.",
    valuePoints: ["National signals", "State comparison", "Intervention priorities"],
    requirements: ["Use the federal signup key", "Land in national dashboards", "Coordinate with school-level signal intact"],
  },
};

function useScrollReveal(selector) {
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return undefined;
    const elements = Array.from(document.querySelectorAll(selector));
    if (!elements.length) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
    );
    elements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [selector]);
}

function AnimatedHeroGraphic() {
  return (
    <div className="auth-landing-graphic" aria-hidden="true">
      <svg viewBox="0 0 240 200" className="auth-landing-illustration">
        <defs>
          <linearGradient id="grad1" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#4f8ef7" />
            <stop offset="100%" stopColor="#7b5ea7" />
          </linearGradient>
          <linearGradient id="grad2" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#2dd4bf" />
            <stop offset="100%" stopColor="#4f8ef7" />
          </linearGradient>
        </defs>
        {/* Orbiting rings */}
        <circle cx="120" cy="100" r="85" fill="none" stroke="url(#grad1)" strokeWidth="1.5" opacity="0.25" className="orbit orbit-1" />
        <circle cx="120" cy="100" r="62" fill="none" stroke="url(#grad2)" strokeWidth="1.5" opacity="0.3" className="orbit orbit-2" />
        <circle cx="120" cy="100" r="38" fill="none" stroke="url(#grad1)" strokeWidth="2" opacity="0.4" className="orbit orbit-3" />
        {/* Center figure */}
        <g className="student-figure">
          <circle cx="120" cy="72" r="16" fill="#fff" opacity="0.95" />
          <path d="M96 120 Q120 88 144 120 L144 160 L96 160 Z" fill="url(#grad1)" opacity="0.9" />
          <rect x="108" y="104" width="24" height="30" rx="4" fill="#fff" opacity="0.9" />
          <path d="M112 110 L128 110" stroke="#1a1f33" strokeWidth="2" strokeLinecap="round" />
          <path d="M112 118 L124 118" stroke="#1a1f33" strokeWidth="2" strokeLinecap="round" />
          <path d="M112 126 L126 126" stroke="#1a1f33" strokeWidth="2" strokeLinecap="round" />
        </g>
        {/* Floating nodes */}
        <circle cx="52" cy="48" r="8" fill="url(#grad2)" className="float-node" />
        <circle cx="190" cy="58" r="6" fill="url(#grad1)" className="float-node" />
        <circle cx="205" cy="140" r="10" fill="url(#grad2)" className="float-node" />
        <circle cx="45" cy="150" r="7" fill="url(#grad1)" className="float-node" />
        {/* Connection lines */}
        <path d="M60 54 L108 70" stroke="#4f8ef7" strokeWidth="1" opacity="0.35" className="connect-line" />
        <path d="M184 64 L136 76" stroke="#4f8ef7" strokeWidth="1" opacity="0.35" className="connect-line" />
        <path d="M198 138 L150 120" stroke="#2dd4bf" strokeWidth="1" opacity="0.35" className="connect-line" />
        <path d="M52 146 L100 122" stroke="#2dd4bf" strokeWidth="1" opacity="0.35" className="connect-line" />
      </svg>
    </div>
  );
}

function FloatingOrbs() {
  return (
    <div className="auth-landing-orbs" aria-hidden="true">
      <div className="auth-landing-orb auth-landing-orb-1" />
      <div className="auth-landing-orb auth-landing-orb-2" />
      <div className="auth-landing-orb auth-landing-orb-3" />
    </div>
  );
}

function ParticleField() {
  return (
    <div className="auth-landing-particles" aria-hidden="true">
      {Array.from({ length: 24 }).map((_, i) => (
        <span key={i} className="auth-landing-particle" style={{ "--i": i }} />
      ))}
    </div>
  );
}

function ProductMockup() {
  return (
    <div className="auth-landing-mockup" aria-hidden="true">
      <div className="auth-landing-mockup-window">
        <div className="auth-landing-mockup-header">
          <span />
          <span />
          <span />
        </div>
        <div className="auth-landing-mockup-body">
          <div className="auth-landing-mockup-sidebar">
            <div className="mockup-block active" />
            <div className="mockup-block" />
            <div className="mockup-block" />
            <div className="mockup-block" />
          </div>
          <div className="auth-landing-mockup-content">
            <div className="mockup-row">
              <div className="mockup-card" />
              <div className="mockup-card" />
              <div className="mockup-card" />
            </div>
            <div className="mockup-row">
              <div className="mockup-list">
                <div className="mockup-list-item" />
                <div className="mockup-list-item" />
                <div className="mockup-list-item" />
              </div>
              <div className="mockup-chart">
                <svg viewBox="0 0 120 80" className="mockup-chart-svg">
                  <polyline
                    fill="none"
                    stroke="url(#grad1)"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points="0,65 24,50 48,58 72,32 96,24 120,10"
                    className="mockup-chart-line"
                  />
                </svg>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function BeforeAfterTable() {
  return (
    <div className="auth-landing-compare">
      <div className="auth-landing-compare-col auth-landing-compare-before">
        <h3>Before StudyFlow</h3>
        {BEFORE_AFTER.map((item) => (
          <div key={item.before} className="auth-landing-compare-item">
            <span className="auth-landing-compare-x">×</span>
            <span>{item.before}</span>
          </div>
        ))}
      </div>
      <div className="auth-landing-compare-col auth-landing-compare-after">
        <h3>With StudyFlow</h3>
        {BEFORE_AFTER.map((item) => (
          <div key={item.after} className="auth-landing-compare-item">
            <span className="auth-landing-compare-check">✓</span>
            <span>{item.after}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TestimonialCard({ quote, name, role }) {
  const avatarMap = {
    student: "🎓",
    parent: "👨‍👩‍👧",
    school: "🏫",
    state: "🏛️",
    federal: "🇳🇬",
  };
  const avatar = avatarMap[role] || "🏫";
  return (
    <blockquote className="auth-landing-testimonial">
      <div className="auth-landing-testimonial-avatar">{avatar}</div>
      <p>“{quote}”</p>
      <footer>— {name}</footer>
    </blockquote>
  );
}

function ScrollReveal({ children, className = "" }) {
  return <div className={`reveal ${className}`.trim()}>{children}</div>;
}

function LandingPanel({ onSignIn, onGetStarted }) {
  useScrollReveal(".reveal");

  return (
    <section className="auth-landing" aria-label="StudyFlow product overview">
      <FloatingOrbs />
      <ParticleField />
      <nav className="auth-landing-nav">
        <div className="auth-landing-logo">StudyFlow</div>
        <div className="auth-landing-nav-actions">
          <button type="button" className="auth-landing-link" onClick={onSignIn}>
            Sign In
          </button>
          <button type="button" className="auth-landing-cta" onClick={onGetStarted}>
            Get Started
          </button>
        </div>
      </nav>

      <div className="auth-landing-body">
        <div className="auth-landing-hero">
          <div className="auth-landing-hero-copy">
            <span className="auth-landing-eyebrow">Education operations platform</span>
            <h1>The operating system for Nigerian schools.</h1>
            <p>
              StudyFlow brings tasks, fees, progress tracking, collaboration, community chats, and
              oversight into one platform — so students, parents, schools, and government work from
              the same truth.
            </p>
            <div className="auth-landing-hero-actions">
              <button type="button" className="auth-landing-cta auth-landing-cta-large" onClick={onGetStarted}>
                Get started — it&apos;s free
              </button>
              <button type="button" className="auth-landing-secondary" onClick={onSignIn}>
                I already have an account
              </button>
            </div>
          </div>
          <AnimatedHeroGraphic />
        </div>

        <ScrollReveal>
          <div className="auth-landing-problem">
            <h2>Schools run on chaos. StudyFlow fixes that.</h2>
            <div className="auth-landing-problem-grid">
              {PROBLEM_CARDS.map((card) => (
                <div key={card.title} className="auth-landing-problem-card">
                  <span className="auth-landing-problem-icon" aria-hidden="true">{card.icon}</span>
                  <strong>{card.title}</strong>
                  <span>{card.line}</span>
                </div>
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-modules">
            <div className="auth-landing-section-header">
              <span className="auth-landing-eyebrow">One platform, many jobs</span>
              <h2>Everything your school needs to run</h2>
              <p>
                Six connected modules that replace the patchwork of apps, notebooks, and phone calls
                schools use today.
              </p>
            </div>
            <div className="auth-landing-module-grid">
              {PLATFORM_MODULES.map((module, index) => (
                <article
                  key={module.title}
                  className="auth-landing-module-card"
                  style={{ "--delay": index }}
                >
                  <span className="auth-landing-module-icon" aria-hidden="true">{module.icon}</span>
                  <h3>{module.title}</h3>
                  <p>{module.description}</p>
                </article>
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-how">
            <h2>How StudyFlow works</h2>
            <div className="auth-landing-how-steps">
              {HOW_IT_WORKS.map((item, index) => (
                <div key={item.step} className="auth-landing-how-step">
                  <div className="auth-landing-how-step-number">{item.step}</div>
                  <span className="auth-landing-how-step-icon" aria-hidden="true">{item.icon}</span>
                  <h3>{item.title}</h3>
                  <p>{item.description}</p>
                  {index < HOW_IT_WORKS.length - 1 && <div className="auth-landing-how-connector" aria-hidden="true" />}
                </div>
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-compare-section">
            <h2>From scattered tools to one system</h2>
            <BeforeAfterTable />
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-preview">
            <div className="auth-landing-preview-copy">
              <h2>One command center. Every operation.</h2>
              <p>
                Tasks, fees, progress, collaboration, community chats, and oversight dashboards —
                all feeding the same real-time picture so nobody is guessing.
              </p>
              <ul>
                <li>Assignments, grading, and progress tracking</li>
                <li>Fee plans, invoices, and Paystack payments</li>
                <li>Meetings, action items, and school-wide chat</li>
                <li>Live reports for schools, states, and ministries</li>
              </ul>
            </div>
            <ProductMockup />
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-stats">
            {STATS.map((stat) => (
              <div key={stat.label} className="auth-landing-stat">
                <strong>{stat.value}</strong>
                <span>{stat.label}</span>
              </div>
            ))}
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-roles">
            <h2>Built for every role in the system</h2>
            <div className="auth-landing-role-grid">
              {ROLE_TEASERS.map((entry) => (
                <div key={entry.role} className="auth-landing-role-card">
                  <span className="auth-landing-role-icon" aria-hidden="true">{entry.icon}</span>
                  <strong>{entry.label}</strong>
                  <span>{entry.line}</span>
                </div>
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-testimonials">
            <h2>Trusted by schools, parents, and ministries</h2>
            <div className="auth-landing-testimonial-grid">
              {TESTIMONIALS.map((t) => (
                <TestimonialCard key={t.name} quote={t.quote} name={t.name} role={t.role} />
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-final">
            <h2>Stop managing school with scattered tools.</h2>
            <p>
              Join students, parents, schools, and government teams using StudyFlow to run
              education operations from one connected platform.
            </p>
            <div className="auth-landing-final-actions">
              <button type="button" className="auth-landing-cta auth-landing-cta-large" onClick={onGetStarted}>
                Get started free
              </button>
              <button type="button" className="auth-landing-secondary" onClick={onSignIn}>
                Sign in to my account
              </button>
            </div>
            <p className="auth-landing-pricing-hint">
              StudyFlow is built for schools that are serious about running smoothly.
              Pricing is tailored to your size — and it pays for itself in recovered fees,
              saved staff hours, and happier parents.
            </p>
          </div>
        </ScrollReveal>

        <footer className="auth-landing-footer">
          © {new Date().getFullYear()} StudyFlow. Built for Nigerian education.
          <span className="auth-landing-pricing-hint-footer">
            Affordable school-wide plans. No hidden charges.
          </span>
        </footer>
      </div>
    </section>
  );
}

// AuthPage is the front door:
// sign in, register, and password reset live in one place.
export default function AuthPage({ onLogin }) {
  const [tab, setTab] = useState("login");
  const [role, setRole] = useState("student");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [schools, setSchools] = useState([]);
  const [loadingSchools, setLoadingSchools] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [showBiometricPrompt, setShowBiometricPrompt] = useState(false);
  const [pendingLogin, setPendingLogin] = useState(null);
  const authCardRef = useRef(null);
  const biometricAvailable = isWebAuthnAvailable();

  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    schoolId: "",
    schoolName: "",
    grade: "",
    stateName: "",
    lgaName: "",
    schoolSignupKey: "",
    stateSignupKey: "",
    federalSignupKey: "",
    childEmail: "",
    childLinkCode: "",
    relationshipLabel: "",
    addressLine: "",
    resetToken: "",
    newPassword: "",
  });

  const email = useMemo(() => form.email.trim().toLowerCase(), [form.email]);
  const activeMode = AUTH_MODE_META[tab] || AUTH_MODE_META.login;
  const activeRoleGuide = ROLE_GUIDES[role] || ROLE_GUIDES.student;
  // Build state->LGA options from known schools so dropdowns stay contextual.
  const stateLgaIndex = useMemo(() => buildStateLgaIndex(schools), [schools]);
  const lgaOptions = useMemo(
    () => getLgaOptionsForState(stateLgaIndex, form.stateName, [form.lgaName]),
    [stateLgaIndex, form.stateName, form.lgaName]
  );
  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  useEffect(() => {
    if (showAuth && authCardRef.current) {
      authCardRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [showAuth]);

  useEffect(() => {
    // Load school list only when register tab is open.
    let active = true;

    async function loadSchools() {
      try {
        setLoadingSchools(true);
        const data = await apiGet("/directory/schools");
        if (!active) return;
        setSchools(Array.isArray(data) ? data : []);
      } catch {
        if (active) setSchools([]);
      } finally {
        if (active) setLoadingSchools(false);
      }
    }

    if (tab === "register") loadSchools();
    return () => {
      active = false;
    };
  }, [tab]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const resetToken = (params.get("resetToken") || "").trim();
    if (!resetToken) return;
    setTab("forgot");
    setField("resetToken", resetToken);
  }, []);

  useEffect(() => {
    const root = document.getElementById("root");
    const html = document.documentElement;
    const body = document.body;

    [body, html, root].forEach((node) => {
      if (!node) return;
      node.style.pointerEvents = "auto";
      node.removeAttribute("inert");
    });

    if (body.style.overflow === "hidden") {
      body.style.overflow = "";
    }

    document
      .querySelectorAll(".modal-overlay")
      .forEach((overlay) => overlay.remove());

    document
      .querySelectorAll("[data-click-guard-disabled='true']")
      .forEach((node) => {
        node.style.pointerEvents = "";
        node.removeAttribute("data-click-guard-disabled");
      });
  }, [tab]);

  async function login() {
    // Authenticate and store token+session on success.
    if (busy) return;
    setError("");
    setInfo("");

    try {
      setBusy(true);
      const data = await apiPost("/auth/login", {
        email,
        password: form.password,
      });

      setToken(data.token);
      setSession(data.user);
      rememberCredentialEmail(email);

      if (biometricAvailable && !hasRegisteredCredential(email)) {
        setPendingLogin(data);
        setShowBiometricPrompt(true);
      } else {
        onLogin(data.user);
      }
    } catch (err) {
      setError(err.message || "Login failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleBiometricLogin() {
    if (busy) return;
    setError("");
    setInfo("");

    try {
      setBusy(true);
      const data = await authenticateWithFingerprint(email);
      setToken(data.token);
      setSession(data.user);
      rememberCredentialEmail(email);
      onLogin(data.user);
    } catch (err) {
      setError(err.message || "Fingerprint sign-in failed. Use your password.");
    } finally {
      setBusy(false);
    }
  }

  async function enableBiometricLogin() {
    if (!pendingLogin) return;
    setError("");
    setInfo("");

    try {
      setBusy(true);
      await registerFingerprintCredential(email);
      setInfo("Fingerprint login enabled for this device.");
      setTimeout(() => {
        setShowBiometricPrompt(false);
        onLogin(pendingLogin.user);
        setPendingLogin(null);
      }, 800);
    } catch (err) {
      setError(err.message || "Could not enable fingerprint login.");
      setTimeout(() => {
        setShowBiometricPrompt(false);
        onLogin(pendingLogin.user);
        setPendingLogin(null);
      }, 1200);
    } finally {
      setBusy(false);
    }
  }

  function skipBiometricLogin() {
    if (!pendingLogin) return;
    setShowBiometricPrompt(false);
    onLogin(pendingLogin.user);
    setPendingLogin(null);
  }

  async function register() {
    // Create user account with role-aware required fields.
    if (busy) return;
    setError("");
    setInfo("");

    const payload = {
      role,
      name: form.name.trim(),
      email,
      password: form.password,
      schoolId: form.schoolId || null,
      schoolName: form.schoolName.trim() || null,
      grade: form.grade.trim() || null,
      stateName: form.stateName.trim() || null,
      lgaName: form.lgaName.trim() || null,
      schoolSignupKey: form.schoolSignupKey.trim() || null,
      stateSignupKey: form.stateSignupKey.trim() || null,
      federalSignupKey: form.federalSignupKey.trim() || null,
      childEmail: form.childEmail.trim().toLowerCase() || null,
      childLinkCode: form.childLinkCode.trim() || null,
      relationshipLabel: form.relationshipLabel.trim() || null,
      addressLine: form.addressLine.trim() || null,
      signupKey:
        role === "school"
          ? form.schoolSignupKey.trim()
          : role === "state"
          ? form.stateSignupKey.trim()
          : role === "federal"
          ? form.federalSignupKey.trim()
          : "",
    };

    if (!payload.name || !payload.email || !payload.password) {
      setError("Name, email, and password are required.");
      return;
    }

    if (role === "student" && !payload.schoolId) {
      setError("School is required for student registration.");
      return;
    }

    if (role === "student" && (!payload.stateName || !payload.lgaName)) {
      setError("State and LGA are required for student registration.");
      return;
    }

    if (role === "school" && (!payload.schoolName || !payload.stateName || !payload.lgaName)) {
      setError("School, state, and LGA are required for school registration.");
      return;
    }

    if (role === "parent") {
      if (!payload.relationshipLabel) {
        setError("Relationship is required for parent/guardian registration.");
        return;
      }
      if (!payload.stateName || !payload.lgaName) {
        setError("State and LGA are required for parent/guardian registration.");
        return;
      }
      if (!payload.addressLine) {
        setError("Location / address is required for parent/guardian registration.");
        return;
      }
    }

    if (role === "state" && !payload.stateName) {
      setError("State is required for state ministry registration.");
      return;
    }

    if (["school", "state", "federal"].includes(role) && !payload.signupKey) {
      setError("Signup key is required for this account type.");
      return;
    }

    try {
      setBusy(true);
      const data = await apiPost("/auth/register", payload);
      setToken(data.token);
      setSession(data.user);
      onLogin(data.user);
    } catch (err) {
      setError(err.message || "Registration failed");
    } finally {
      setBusy(false);
    }
  }

  async function requestPasswordReset() {
    // Ask backend for a reset token workflow.
    if (busy) return;
    setError("");
    setInfo("");

    if (!email) {
      setError("Email is required.");
      return;
    }

    try {
      setBusy(true);
      const data = await apiPost("/auth/forgot-password", { email });
      setInfo(
        data?.message ||
          "If an account exists for that email, a reset token has been generated."
      );
      if (data?.debugResetToken) {
        setField("resetToken", data.debugResetToken);
      }
    } catch (err) {
      setError(err.message || "Failed to request password reset.");
    } finally {
      setBusy(false);
    }
  }

  async function resetPassword() {
    if (busy) return;
    setError("");
    setInfo("");

    const resetToken = form.resetToken.trim();
    const nextPassword = form.newPassword.trim();

    if (!resetToken || !nextPassword) {
      setError("Reset token and new password are required.");
      return;
    }

    try {
      setBusy(true);
      const data = await apiPost("/auth/reset-password", {
        token: resetToken,
        newPassword: nextPassword,
      });
      setInfo(data?.message || "Password reset successful. You can now sign in.");
      setField("password", "");
      setField("newPassword", "");
      setField("resetToken", "");
      setTab("login");
    } catch (err) {
      setError(err.message || "Failed to reset password.");
    } finally {
      setBusy(false);
    }
  }

  function scrollToCard() {
    authCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function handleSignIn() {
    setTab("login");
    setError("");
    setInfo("");
    setShowAuth(true);
    scrollToCard();
  }

  function handleGetStarted() {
    setTab("register");
    setError("");
    setInfo("");
    setShowAuth(true);
    scrollToCard();
  }

  function handleCloseAuth() {
    setShowAuth(false);
    setError("");
    setInfo("");
  }

  return (
    <div className={`auth-page ${showAuth ? "auth-page--with-form" : "auth-page--landing-only"}`}>
      <LandingPanel onSignIn={handleSignIn} onGetStarted={handleGetStarted} />
      {showAuth && (
      <div ref={authCardRef} className="auth-card">
        <button
          type="button"
          className="auth-card-close"
          onClick={handleCloseAuth}
          aria-label="Close sign in"
        >
          ← Back
        </button>
        <div className="auth-logo">StudyFlow</div>
        <div className="auth-logo">StudyFlow</div>
        <div className="auth-kicker">{activeMode.eyebrow}</div>
        <div className="auth-tagline">{activeMode.description}</div>

        <div className="auth-spotlight-grid">
          {activeMode.spotlight.map((entry) => (
            <article key={entry} className="auth-spotlight-item">
              <span className="auth-spotlight-dot" />
              <p>{entry}</p>
            </article>
          ))}
        </div>

        <div className="auth-tabs">
          <button
            type="button"
            className={`auth-tab ${tab === "login" ? "active" : ""}`}
            onClick={() => {
              setError("");
              setInfo("");
              setTab("login");
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            className={`auth-tab ${tab === "register" ? "active" : ""}`}
            onClick={() => {
              setError("");
              setInfo("");
              setTab("register");
            }}
          >
            Register
          </button>
          <button
            type="button"
            className={`auth-tab ${tab === "forgot" ? "active" : ""}`}
            onClick={() => {
              setError("");
              setInfo("");
              setTab("forgot");
            }}
          >
            Reset
          </button>
        </div>

        {tab === "register" && (
          <>
            <div className="field">
              <label>Account Type</label>
              <div className="role-selector role-selector-5">
                {roleOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`role-btn ${role === opt.id ? "active" : ""}`}
                    onClick={() => setRole(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="auth-role-guide">
                <div className="auth-role-guide-head">
                  <div>
                    <div className="auth-role-guide-kicker">{ROLE_LABELS[role]} path</div>
                    <strong>{activeRoleGuide.title}</strong>
                  </div>
                  <span className="auth-role-guide-badge">Guided setup</span>
                </div>
                <p>{activeRoleGuide.summary}</p>
                <div className="auth-role-guide-pills">
                  {activeRoleGuide.valuePoints.map((entry) => (
                    <span key={entry} className="auth-role-guide-pill">
                      {entry}
                    </span>
                  ))}
                </div>
                <div className="auth-role-guide-list">
                  {activeRoleGuide.requirements.map((entry) => (
                    <div key={entry} className="auth-role-guide-item">
                      <span className="auth-role-guide-mark">+</span>
                      <span>{entry}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="field">
              <label>Display Name *</label>
              <input
                placeholder="e.g. Ada Okonkwo"
                value={form.name}
                onChange={(event) => setField("name", event.target.value)}
              />
            </div>

            {role === "student" && (
              <>
                <div className="field">
                  <label>School *</label>
                  <select
                    value={form.schoolId}
                    onChange={(event) => {
                      const selected = schools.find((s) => s.id === event.target.value);
                      setField("schoolId", event.target.value);
                      setField("schoolName", selected?.name || "");
                      setField("stateName", selected?.stateName || "");
                      setField("lgaName", selected?.lgaName || "");
                    }}
                    disabled={loadingSchools}
                  >
                    <option value="">
                      {loadingSchools ? "Loading schools..." : "Select school"}
                    </option>
                    {schools.map((school) => (
                      <option key={school.id} value={school.id}>
                        {school.name} - {school.lgaName}, {school.stateName}
                      </option>
                    ))}
                  </select>
                  {!loadingSchools && !schools.length && (
                    <div className="panel-hint">
                      No schools available yet. Register a school/teacher account first.
                    </div>
                  )}
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                  <div className="field">
                    <label>Grade / Class</label>
                    <input
                      placeholder="e.g. SS2"
                      value={form.grade}
                      onChange={(event) => setField("grade", event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>State *</label>
                    <select
                      value={form.stateName}
                      disabled
                    >
                      <option value="">
                        {form.schoolId ? "Auto from selected school" : "Select school first"}
                      </option>
                      {NIGERIA_STATES.map((stateName) => (
                        <option key={stateName} value={stateName}>
                          {stateName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label>LGA *</label>
                  <select value={form.lgaName} disabled>
                    <option value="">
                      {form.schoolId ? "Auto from selected school" : "Select school first"}
                    </option>
                    {lgaOptions.map((lgaName) => (
                      <option key={lgaName} value={lgaName}>
                        {lgaName}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            {role === "school" && (
              <>
                <div className="field">
                  <label>School / Teacher Name *</label>
                  <input
                    placeholder="e.g. Lagos Model College"
                    value={form.schoolName}
                    onChange={(event) => setField("schoolName", event.target.value)}
                  />
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                  <div className="field">
                    <label>State *</label>
                    <select
                      value={form.stateName}
                      onChange={(event) => {
                        setField("stateName", event.target.value);
                        setField("lgaName", "");
                      }}
                    >
                      <option value="">Select state</option>
                      {NIGERIA_STATES.map((stateName) => (
                        <option key={stateName} value={stateName}>
                          {stateName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>LGA *</label>
                    <select
                      value={form.lgaName}
                      onChange={(event) => setField("lgaName", event.target.value)}
                      disabled={!form.stateName}
                    >
                      <option value="">{form.stateName ? "Select LGA" : "Select state first"}</option>
                      {lgaOptions.map((lgaName) => (
                        <option key={lgaName} value={lgaName}>
                          {lgaName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}

            {role === "parent" && (
              <>
                <div className="field">
                  <label>Child Student Email (optional)</label>
                  <input
                    placeholder="e.g. student@email.com"
                    value={form.childEmail}
                    onChange={(event) => setField("childEmail", event.target.value)}
                  />
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                  <div className="field">
                    <label>Student Link Code (optional)</label>
                    <input
                      placeholder="e.g. 8J4K2M7Q"
                      value={form.childLinkCode}
                      onChange={(event) => setField("childLinkCode", event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Relationship *</label>
                    <select
                      value={form.relationshipLabel}
                      onChange={(event) => setField("relationshipLabel", event.target.value)}
                    >
                      <option value="">Select relationship</option>
                      {PARENT_RELATIONSHIP_OPTIONS.map((entry) => (
                        <option key={entry} value={entry}>
                          {entry}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                  <div className="field">
                    <label>State *</label>
                    <select
                      value={form.stateName}
                      onChange={(event) => {
                        setField("stateName", event.target.value);
                        setField("lgaName", "");
                      }}
                    >
                      <option value="">Select state</option>
                      {NIGERIA_STATES.map((stateName) => (
                        <option key={stateName} value={stateName}>
                          {stateName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>LGA *</label>
                    <select
                      value={form.lgaName}
                      onChange={(event) => setField("lgaName", event.target.value)}
                      disabled={!form.stateName}
                    >
                      <option value="">{form.stateName ? "Select LGA" : "Select state first"}</option>
                      {lgaOptions.map((lgaName) => (
                        <option key={lgaName} value={lgaName}>
                          {lgaName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label>Location / Address *</label>
                  <input
                    placeholder="House address or nearest landmark"
                    value={form.addressLine}
                    onChange={(event) => setField("addressLine", event.target.value)}
                  />
                  </div>
                <div className="panel-hint">
                  You can still link your child later from the parent dashboard if you skip this now.
                </div>
              </>
            )}

            {role === "state" && (
              <div className="field">
                <label>State *</label>
                <select
                  value={form.stateName}
                  onChange={(event) => setField("stateName", event.target.value)}
                >
                  <option value="">Select state</option>
                  {NIGERIA_STATES.map((stateName) => (
                    <option key={stateName} value={stateName}>
                      {stateName}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {role === "federal" && (
              <div className="field">
                <label>Federal Signup Key *</label>
                <input
                  placeholder="Secure invite key from administrator"
                  value={form.federalSignupKey}
                  onChange={(event) => setField("federalSignupKey", event.target.value)}
                />
              </div>
            )}

            {role === "school" && (
              <div className="field">
                <label>School Signup Key *</label>
                <input
                  placeholder="Secure invite key from administrator"
                  value={form.schoolSignupKey}
                  onChange={(event) => setField("schoolSignupKey", event.target.value)}
                />
              </div>
            )}

            {role === "state" && (
              <div className="field">
                <label>State Signup Key *</label>
                <input
                  placeholder="Secure invite key from administrator"
                  value={form.stateSignupKey}
                  onChange={(event) => setField("stateSignupKey", event.target.value)}
                />
              </div>
            )}
          </>
        )}

        {error && <div className="error-msg">{error}</div>}
        {info && <div className="info-msg">{info}</div>}

        {tab === "forgot" ? (
          <>
            <div className="field">
              <label>Email Address *</label>
              <input
                type="email"
                placeholder="you@example.com"
                value={form.email}
                onChange={(event) => setField("email", event.target.value)}
                autoComplete="email"
              />
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-full"
              disabled={busy}
              onClick={requestPasswordReset}
            >
              {busy ? "Please wait..." : "Generate Reset Token"}
            </button>

            <div className="field">
              <label>Reset Token *</label>
              <input
                placeholder="Paste reset token"
                value={form.resetToken}
                onChange={(event) => setField("resetToken", event.target.value)}
              />
            </div>

            <div className="field">
              <label>New Password *</label>
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                <input
                  style={{ flex: 1 }}
                  type={showPassword ? "text" : "password"}
                  placeholder="Set new password"
                  value={form.newPassword}
                  onChange={(event) => setField("newPassword", event.target.value)}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  className="btn-icon"
                  title={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            <button
              type="button"
              className="btn btn-primary btn-full"
              disabled={busy}
              onClick={resetPassword}
            >
              {busy ? "Please wait..." : "Reset Password"}
            </button>
          </>
        ) : (
          <>
            <div className="field">
              <label>Email Address *</label>
              <input
                type="email"
                placeholder="you@example.com"
                value={form.email}
                onChange={(event) => setField("email", event.target.value)}
                autoComplete="email"
              />
            </div>

            <div className="field">
              <label>Password *</label>
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                <input
                  style={{ flex: 1 }}
                  type={showPassword ? "text" : "password"}
                  placeholder="Enter your password"
                  value={form.password}
                  onChange={(event) => setField("password", event.target.value)}
                  autoComplete={tab === "login" ? "current-password" : "new-password"}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      if (tab === "login") login();
                      else register();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-icon"
                  title={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            {tab === "login" && (
              <button
                type="button"
                className="btn btn-ghost btn-full"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setInfo("");
                  setTab("forgot");
                }}
              >
                Forgot Password?
              </button>
            )}

            {tab === "login" && biometricAvailable && hasRegisteredCredential(email) && (
              <button
                type="button"
                className="btn btn-secondary btn-full"
                disabled={busy}
                onClick={handleBiometricLogin}
              >
                {busy ? "Please wait..." : "Sign in with fingerprint / face unlock"}
              </button>
            )}

            <button
              type="button"
              className="btn btn-primary btn-full"
              disabled={busy}
              onClick={tab === "login" ? login : register}
            >
              {busy
                ? "Please wait..."
                : tab === "login"
                  ? "Sign In"
                  : `Create ${ROLE_LABELS[role]} Account`}
            </button>
          </>
        )}

        {showBiometricPrompt && pendingLogin && (
          <div className="auth-biometric-prompt">
            <div className="auth-biometric-prompt-card">
              <h3>Sign in faster next time?</h3>
              <p>
                Enable fingerprint or face unlock on this device so you do not have to type
                your password every time.
              </p>
              <div className="auth-biometric-prompt-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-full"
                  disabled={busy}
                  onClick={enableBiometricLogin}
                >
                  {busy ? "Please wait..." : "Enable fingerprint login"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-full"
                  disabled={busy}
                  onClick={skipBiometricLogin}
                >
                  Not now
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
