import { useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost, setToken } from "../lib/api";
import { PARENT_RELATIONSHIP_OPTIONS, ROLE_LABELS } from "../lib/constants";
import {
  NIGERIA_STATES,
  buildStateLgaIndex,
  getLgaOptionsForState,
} from "../lib/locationData";
import { setSession } from "../lib/storage";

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

const LANDING_FEATURES = [
  {
    icon: "📝",
    title: "Assignments that don’t get lost",
    description:
      "Teachers assign, students submit, and grades flow back into one continuous workflow with deadline warnings before things slip.",
  },
  {
    icon: "💳",
    title: "School fees with online checkout",
    description:
      "Issue fee plans and invoices, collect payments via Paystack or manual confirmation, and give parents instant receipt visibility.",
  },
  {
    icon: "👨‍👩‍👧",
    title: "Parents see warning signs early",
    description:
      "Link a parent to a child and they get progress, task status, and fee items in one place — no more WhatsApp screenshots.",
  },
  {
    icon: "📊",
    title: "State and federal oversight",
    description:
      "Spot weak schools, LGA pressure points, and intervention priorities across a state or the whole country without losing local detail.",
  },
];

const PROBLEM_CARDS = [
  {
    icon: "📓",
    title: "Assignments disappear",
    line: "Tasks live in notebooks, chats, and memory — so deadlines get missed.",
  },
  {
    icon: "💸",
    title: "Fees are hard to track",
    line: "Schools chase payments manually and parents rarely see what they owe.",
  },
  {
    icon: "⏳",
    title: "Parents are last to know",
    line: "By the time a parent hears about a problem, it is already on a report card.",
  },
  {
    icon: "🚨",
    title: "Intervention is too late",
    line: "States and ministries only see risk after schools have already failed.",
  },
];

const HOW_IT_WORKS = [
  {
    step: "1",
    icon: "📤",
    title: "Teacher assigns work",
    description: "Create tasks, set deadlines, and attach materials in seconds.",
  },
  {
    step: "2",
    icon: "✅",
    title: "Student submits",
    description: "Students see exactly what is due next and hand it in from any device.",
  },
  {
    step: "3",
    icon: "🔔",
    title: "Everyone stays informed",
    description: "Parents, schools, and ministries get clear signals — not noise.",
  },
];

const BEFORE_AFTER = [
  { before: "WhatsApp groups full of lost homework photos", after: "One task list per student with deadlines" },
  { before: "Paper fee receipts and unclear balances", after: "Invoices, payments, and receipts in one place" },
  { before: "Parents hear about problems at term end", after: "Early alerts while the child can still catch up" },
  { before: "Reports compiled manually for ministries", after: "Live dashboards across schools and LGAs" },
];

const ROLE_TEASERS = [
  { role: "student", icon: "🎓", label: "Students", line: "Know the next task and deadline before it becomes a problem." },
  { role: "parent", icon: "👨‍👩‍👧", label: "Parents", line: "Catch slippage early and support without guessing." },
  { role: "school", icon: "🏫", label: "Schools", line: "Run academics and revenue from one cleaner surface." },
  { role: "state", icon: "🏛️", label: "State Ministries", line: "Find intervention needs before weak schools spread failure." },
  { role: "federal", icon: "🇳🇬", label: "Federal", line: "Compare state signals and coordinate national action." },
];

const TESTIMONIALS = [
  {
    quote: "I used to forget assignments. Now I open StudyFlow and see exactly what to do next.",
    name: "Ada, SS2 student",
    role: "student",
  },
  {
    quote: "I saw my son was falling behind in math two weeks before the test. We fixed it early.",
    name: "Mrs. Okafor",
    role: "parent",
  },
  {
    quote: "Fee collection used to take weeks. Parents pay online and the receipt is instant.",
    name: "Principal Bello",
    role: "school",
  },
];

const STATS = [
  { value: "7,800+", label: "demo accounts seeded" },
  { value: "37", label: "Nigerian states covered" },
  { value: "5", label: "role-based workspaces" },
  { value: "24/7", label: "visibility for parents" },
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
  const avatar = role === "student" ? "🎓" : role === "parent" ? "👨‍👩‍👧" : "🏫";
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
            <h1>Every role in Nigerian schools, connected.</h1>
            <p>
              StudyFlow replaces scattered notebooks, WhatsApp threads, and paper fee receipts with
              one role-aware workspace: assignments, payments, parent visibility, and government
              oversight connected end-to-end.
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
            <h2>Why schools need this</h2>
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
            <h2>From chaos to clarity</h2>
            <BeforeAfterTable />
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-preview">
            <div className="auth-landing-preview-copy">
              <h2>One dashboard. Every signal.</h2>
              <p>
                See tasks, submissions, fee balances, and intervention alerts in a single view —
                instead of switching between notebooks, bank apps, and WhatsApp groups.
              </p>
              <ul>
                <li>Clear next actions for every role</li>
                <li>Deadline risk before things slip</li>
                <li>Payment status and receipts at a glance</li>
              </ul>
            </div>
            <ProductMockup />
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-solution">
            <h2>What StudyFlow does differently</h2>
            <div className="auth-landing-features">
              {LANDING_FEATURES.map((feature) => (
                <article key={feature.title} className="auth-landing-feature">
                  <span className="auth-landing-feature-icon" aria-hidden="true">
                    {feature.icon}
                  </span>
                  <h3>{feature.title}</h3>
                  <p>{feature.description}</p>
                </article>
              ))}
            </div>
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
            <h2>What people are saying</h2>
            <div className="auth-landing-testimonial-grid">
              {TESTIMONIALS.map((t) => (
                <TestimonialCard key={t.name} quote={t.quote} name={t.name} role={t.role} />
              ))}
            </div>
          </div>
        </ScrollReveal>

        <ScrollReveal>
          <div className="auth-landing-final">
            <h2>Start with the role that matches your job.</h2>
            <p>
              Students, parents, schools, state ministries, and federal coordinators each get a
              workspace tuned to the outcomes they are responsible for.
            </p>
            <div className="auth-landing-final-actions">
              <button type="button" className="auth-landing-cta auth-landing-cta-large" onClick={onGetStarted}>
                Create your free account
              </button>
              <button type="button" className="auth-landing-secondary" onClick={onSignIn}>
                Sign in to an existing account
              </button>
            </div>
          </div>
        </ScrollReveal>

        <footer className="auth-landing-footer">
          © {new Date().getFullYear()} StudyFlow. Built for Nigerian education.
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
  const authCardRef = useRef(null);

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
      onLogin(data.user);
    } catch (err) {
      setError(err.message || "Login failed");
    } finally {
      setBusy(false);
    }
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
    scrollToCard();
  }

  function handleGetStarted() {
    setTab("register");
    setError("");
    setInfo("");
    scrollToCard();
  }

  return (
    <div className="auth-page">
      <LandingPanel onSignIn={handleSignIn} onGetStarted={handleGetStarted} />
      <div ref={authCardRef} className="auth-card">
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
      </div>
    </div>
  );
}
