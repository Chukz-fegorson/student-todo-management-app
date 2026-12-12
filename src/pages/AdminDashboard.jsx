import { useEffect, useMemo, useState } from "react";
import { apiGet, apiPatch, apiPost } from "../lib/api";
import { ROLE_LABELS } from "../lib/constants";
import { NIGERIA_STATES } from "../lib/locationData";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "keys", label: "Signup Keys" },
  { id: "users", label: "Users" },
  { id: "schools", label: "Schools" },
  { id: "audit", label: "Audit Log" },
];

function formatDate(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-NG");
}

function formatKeyShort(key) {
  if (!key) return "";
  if (key.length <= 12) return key;
  return `${key.slice(0, 6)}...${key.slice(-6)}`;
}

function Card({ children, className = "" }) {
  return <div className={`card ${className}`}>{children}</div>;
}

function Badge({ children, type = "neutral" }) {
  const map = {
    neutral: "badge",
    success: "badge badge-success",
    danger: "badge badge-danger",
    warning: "badge badge-warning",
  };
  return <span className={map[type] || map.neutral}>{children}</span>;
}

export default function AdminDashboard() {
  const [activeTab, setActiveTab] = useState("overview");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");

  const [stats, setStats] = useState(null);
  const [keys, setKeys] = useState([]);
  const [keyUses, setKeyUses] = useState([]);
  const [users, setUsers] = useState([]);
  const [auditEvents, setAuditEvents] = useState([]);

  const [newKey, setNewKey] = useState({
    role: "school",
    label: "",
    stateName: "",
    schoolId: "",
    expiresAt: "",
    maxUses: "",
  });
  const [createdKey, setCreatedKey] = useState(null);

  const [userFilters, setUserFilters] = useState({ query: "", role: "", status: "" });
  const [auditFilters, setAuditFilters] = useState({ eventType: "", status: "" });

  const [schools, setSchools] = useState([]);
  const [schoolFilters, setSchoolFilters] = useState({ query: "", status: "", state: "" });

  const [resetLink, setResetLink] = useState("");

  function setMessage(err, msg) {
    setError(err || "");
    if (msg) setInfo(msg);
  }

  function clearMessages() {
    setError("");
    setInfo("");
  }

  async function loadStats() {
    try {
      const data = await apiGet("/admin/signup-keys");
      const userCountData = await apiGet("/admin/users?limit=1");
      const activeKeys = data.filter(
        (k) => !k.revokedAt && (!k.expiresAt || new Date(k.expiresAt) > new Date())
      ).length;
      setStats({
        totalKeys: data.length,
        activeKeys,
        totalUsers: userCountData.length || 0,
      });
    } catch {
      // Stats are best-effort.
    }
  }

  async function loadKeys() {
    setLoading(true);
    try {
      const data = await apiGet("/admin/signup-keys");
      setKeys(data);
      const uses = await apiGet("/admin/signup-key-uses");
      setKeyUses(uses);
    } catch (err) {
      setMessage(err.message, "");
    } finally {
      setLoading(false);
    }
  }

  async function loadUsers() {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (userFilters.query) params.set("query", userFilters.query);
      if (userFilters.role) params.set("role", userFilters.role);
      if (userFilters.status) params.set("status", userFilters.status);
      const data = await apiGet(`/admin/users?${params.toString()}`);
      setUsers(data);
    } catch (err) {
      setMessage(err.message, "");
    } finally {
      setLoading(false);
    }
  }

  async function loadAudit() {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (auditFilters.eventType) params.set("eventType", auditFilters.eventType);
      if (auditFilters.status) params.set("status", auditFilters.status);
      const data = await apiGet(`/admin/audit-events?${params.toString()}`);
      setAuditEvents(data);
    } catch (err) {
      setMessage(err.message, "");
    } finally {
      setLoading(false);
    }
  }

  async function loadSchools() {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (schoolFilters.query) params.set("query", schoolFilters.query);
      if (schoolFilters.status) params.set("status", schoolFilters.status);
      if (schoolFilters.state) params.set("state", schoolFilters.state);
      const data = await apiGet(`/admin/schools?${params.toString()}`);
      setSchools(data);
    } catch (err) {
      setMessage(err.message, "");
    } finally {
      setLoading(false);
    }
  }

  async function handleRoleChange(userId, newRole) {
    clearMessages();
    try {
      await apiPatch(`/admin/users/${userId}/role`, { role: newRole });
      loadUsers();
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  async function handleResetPassword(userId) {
    clearMessages();
    setResetLink("");
    try {
      const data = await apiPost(`/admin/users/${userId}/reset-password`, {});
      setResetLink(data.resetLink);
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  async function downloadAuditCsv() {
    clearMessages();
    try {
      const params = new URLSearchParams();
      params.set("format", "csv");
      if (auditFilters.eventType) params.set("eventType", auditFilters.eventType);
      if (auditFilters.status) params.set("status", auditFilters.status);
      const response = await fetch(
        `${import.meta.env.VITE_API_URL || "http://localhost:4000"}/admin/audit-events?${params.toString()}`,
        {
          headers: { Authorization: `Bearer ${localStorage.getItem("studyflow_token") || ""}` },
        }
      );
      if (!response.ok) throw new Error("Failed to download CSV");
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `studyflow-audit-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  useEffect(() => {
    loadStats();
    if (activeTab === "keys") loadKeys();
    if (activeTab === "users") loadUsers();
    if (activeTab === "schools") loadSchools();
    if (activeTab === "audit") loadAudit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeTab,
    userFilters.role,
    userFilters.status,
    schoolFilters.status,
    schoolFilters.state,
    auditFilters.eventType,
    auditFilters.status,
  ]);

  async function handleCreateKey(event) {
    event.preventDefault();
    clearMessages();
    setCreatedKey(null);
    try {
      const body = {
        role: newKey.role,
        label: newKey.label,
        stateName: newKey.role === "state" ? newKey.stateName : "",
        schoolId: newKey.role === "school" ? newKey.schoolId : "",
        expiresAt: newKey.expiresAt || null,
        maxUses: newKey.maxUses ? Number(newKey.maxUses) : null,
      };
      const data = await apiPost("/admin/signup-keys", body);
      setCreatedKey(data);
      setNewKey({ role: "school", label: "", stateName: "", schoolId: "", expiresAt: "", maxUses: "" });
      loadKeys();
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  async function handleRevokeKey(keyId) {
    clearMessages();
    if (!window.confirm("Revoke this signup key? It will no longer allow new registrations.")) return;
    try {
      await apiPatch(`/admin/signup-keys/${keyId}/revoke`, {});
      loadKeys();
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  async function handleToggleUserStatus(userId, currentStatus) {
    clearMessages();
    const nextStatus = currentStatus === "active" ? "suspended" : "active";
    const reason = nextStatus === "suspended" ? window.prompt("Reason for suspension (optional):") : "";
    try {
      await apiPatch(`/admin/users/${userId}/status`, { status: nextStatus, reason });
      loadUsers();
    } catch (err) {
      setMessage(err.message, "");
    }
  }

  const keyUseByKeyId = useMemo(() => {
    const map = new Map();
    for (const use of keyUses) {
      if (!map.has(use.signupKeyId)) map.set(use.signupKeyId, []);
      map.get(use.signupKeyId).push(use);
    }
    return map;
  }, [keyUses]);

  function renderOverview() {
    return (
      <div className="admin-grid">
        <Card>
          <h3>Signup keys</h3>
          <div className="stat-value">{stats?.totalKeys ?? "—"}</div>
          <p>{stats?.activeKeys ?? "—"} active</p>
        </Card>
        <Card>
          <h3>Total users</h3>
          <div className="stat-value">{stats?.totalUsers ?? "—"}</div>
          <p>Across all roles</p>
        </Card>
        <Card className="admin-wide-card">
          <h3>Quick actions</h3>
          <div className="button-row">
            <button className="btn btn-primary" onClick={() => setActiveTab("keys")}>
              Manage signup keys
            </button>
            <button className="btn btn-primary" onClick={() => setActiveTab("users")}>
              Manage users
            </button>
            <button className="btn btn-ghost" onClick={() => setActiveTab("audit")}>
              View audit log
            </button>
          </div>
        </Card>
      </div>
    );
  }

  function renderKeys() {
    return (
      <div className="admin-section">
        <Card>
          <h3>Create signup key</h3>
          <form onSubmit={handleCreateKey} className="admin-form">
            <div className="field">
              <label>Role *</label>
              <select
                value={newKey.role}
                onChange={(e) => setNewKey({ ...newKey, role: e.target.value })}
              >
                <option value="school">School</option>
                <option value="state">State Ministry</option>
                <option value="federal">Federal Ministry</option>
              </select>
            </div>
            <div className="field">
              <label>Label</label>
              <input
                placeholder="e.g. Lagos Ministry Q1 2027"
                value={newKey.label}
                onChange={(e) => setNewKey({ ...newKey, label: e.target.value })}
              />
            </div>
            {newKey.role === "state" && (
              <div className="field">
                <label>State *</label>
                <select
                  value={newKey.stateName}
                  onChange={(e) => setNewKey({ ...newKey, stateName: e.target.value })}
                >
                  <option value="">Select state</option>
                  {NIGERIA_STATES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {newKey.role === "school" && (
              <div className="field">
                <label>School ID (optional scope)</label>
                <input
                  placeholder="Leave blank for any school"
                  value={newKey.schoolId}
                  onChange={(e) => setNewKey({ ...newKey, schoolId: e.target.value })}
                />
              </div>
            )}
            <div className="field">
              <label>Expires at (optional)</label>
              <input
                type="datetime-local"
                value={newKey.expiresAt}
                onChange={(e) => setNewKey({ ...newKey, expiresAt: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Max uses (optional)</label>
              <input
                type="number"
                min={1}
                placeholder="Unlimited"
                value={newKey.maxUses}
                onChange={(e) => setNewKey({ ...newKey, maxUses: e.target.value })}
              />
            </div>
            <button type="submit" className="btn btn-primary">
              Create key
            </button>
          </form>

          {createdKey && (
            <div className="admin-key-reveal">
              <strong>Key created. Copy it now — it will not be shown again.</strong>
              <code>{createdKey.plaintextKey}</code>
              <button
                className="btn btn-sm"
                onClick={() => navigator.clipboard.writeText(createdKey.plaintextKey)}
              >
                Copy
              </button>
            </div>
          )}
        </Card>

        <Card>
          <h3>Existing keys</h3>
          {keys.length === 0 ? (
            <p>No signup keys yet.</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Label</th>
                  <th>Scope</th>
                  <th>Status</th>
                  <th>Uses</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((key) => {
                  const isRevoked = !!key.revokedAt;
                  const isExpired = key.expiresAt && new Date(key.expiresAt) <= new Date();
                  const isExhausted = key.maxUses !== null && key.useCount >= key.maxUses;
                  const uses = keyUseByKeyId.get(key.id) || [];
                  return (
                    <tr key={key.id}>
                      <td>{ROLE_LABELS[key.role] || key.role}</td>
                      <td>{key.label || "—"}</td>
                      <td>
                        {key.stateName || key.schoolId || "Unscoped"}
                      </td>
                      <td>
                        {isRevoked ? (
                          <Badge type="danger">Revoked</Badge>
                        ) : isExpired ? (
                          <Badge type="warning">Expired</Badge>
                        ) : isExhausted ? (
                          <Badge type="warning">Exhausted</Badge>
                        ) : (
                          <Badge type="success">Active</Badge>
                        )}
                      </td>
                      <td>
                        {key.useCount}
                        {key.maxUses !== null ? ` / ${key.maxUses}` : ""}
                      </td>
                      <td>{formatDate(key.createdAt)}</td>
                      <td>
                        {!isRevoked && (
                          <button
                            className="btn btn-sm btn-danger"
                            onClick={() => handleRevokeKey(key.id)}
                          >
                            Revoke
                          </button>
                        )}
                        {uses.length > 0 && (
                          <details className="admin-details">
                            <summary>{uses.length} use(s)</summary>
                            <ul>
                              {uses.map((u) => (
                                <li key={u.id}>
                                  {u.usedByEmail} on {formatDate(u.usedAt)}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    );
  }

  function renderUsers() {
    return (
      <div className="admin-section">
        <Card>
          <h3>Users</h3>
          <div className="admin-filters">
            <input
              placeholder="Search name or email"
              value={userFilters.query}
              onChange={(e) => setUserFilters({ ...userFilters, query: e.target.value })}
            />
            <select
              value={userFilters.role}
              onChange={(e) => setUserFilters({ ...userFilters, role: e.target.value })}
            >
              <option value="">All roles</option>
              {Object.entries(ROLE_LABELS).map(([role, label]) => (
                <option key={role} value={role}>
                  {label}
                </option>
              ))}
            </select>
            <select
              value={userFilters.status}
              onChange={(e) => setUserFilters({ ...userFilters, status: e.target.value })}
            >
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </select>
            <button className="btn btn-primary" onClick={loadUsers}>
              Search
            </button>
          </div>

          {users.length === 0 ? (
            <p>No users found.</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Scope</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.email}</td>
                    <td>{ROLE_LABELS[u.role] || u.role}</td>
                    <td>
                      {u.status === "active" ? (
                        <Badge type="success">Active</Badge>
                      ) : (
                        <Badge type="danger">Suspended</Badge>
                      )}
                    </td>
                    <td>
                      {u.schoolName || u.stateName || u.lgaName || "—"}
                    </td>
                    <td>{formatDate(u.createdAt)}</td>
                    <td className="admin-actions">
                      <select
                        value={u.role}
                        onChange={(e) => handleRoleChange(u.id, e.target.value)}
                        className="admin-role-select"
                      >
                        {Object.entries(ROLE_LABELS).map(([role, label]) => (
                          <option key={role} value={role}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        className={`btn btn-sm ${u.status === "active" ? "btn-danger" : "btn-primary"}`}
                        onClick={() => handleToggleUserStatus(u.id, u.status)}
                      >
                        {u.status === "active" ? "Suspend" : "Reactivate"}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => handleResetPassword(u.id)}
                      >
                        Reset password
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {resetLink && (
            <div className="admin-key-reveal">
              <strong>Reset link (copy and send securely):</strong>
              <code>{resetLink}</code>
              <button
                className="btn btn-sm"
                onClick={() => navigator.clipboard.writeText(resetLink)}
              >
                Copy
              </button>
            </div>
          )}
        </Card>
      </div>
    );
  }

  function renderSchools() {
    return (
      <div className="admin-section">
        <Card>
          <h3>Schools</h3>
          <div className="admin-filters">
            <input
              placeholder="Search school name"
              value={schoolFilters.query}
              onChange={(e) => setSchoolFilters({ ...schoolFilters, query: e.target.value })}
            />
            <select
              value={schoolFilters.status}
              onChange={(e) => setSchoolFilters({ ...schoolFilters, status: e.target.value })}
            >
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </select>
            <select
              value={schoolFilters.state}
              onChange={(e) => setSchoolFilters({ ...schoolFilters, state: e.target.value })}
            >
              <option value="">All states</option>
              {NIGERIA_STATES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <button className="btn btn-primary" onClick={loadSchools}>
              Search
            </button>
          </div>

          {schools.length === 0 ? (
            <p>No schools found.</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>State / LGA</th>
                  <th>Status</th>
                  <th>Students</th>
                  <th>Staff</th>
                  <th>Tasks</th>
                  <th>Owner</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {schools.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td>
                      {s.stateName}
                      <br />
                      <small>{s.lgaName}</small>
                    </td>
                    <td>
                      {s.status === "active" ? (
                        <Badge type="success">Active</Badge>
                      ) : (
                        <Badge type="danger">Suspended</Badge>
                      )}
                    </td>
                    <td>{s.studentCount}</td>
                    <td>{s.staffCount}</td>
                    <td>{s.taskCount}</td>
                    <td>
                      {s.ownerName || "—"}
                      <br />
                      <small>{s.ownerEmail || ""}</small>
                    </td>
                    <td>{formatDate(s.createdAt)}</td>
                    <td>
                      <button
                        className={`btn btn-sm ${s.status === "active" ? "btn-danger" : "btn-primary"}`}
                        onClick={async () => {
                          const nextStatus = s.status === "active" ? "suspended" : "active";
                          const reason = nextStatus === "suspended" ? window.prompt("Reason for suspension (optional):") : "";
                          try {
                            await apiPatch(`/admin/schools/${s.id}/status`, { status: nextStatus, reason });
                            loadSchools();
                          } catch (err) {
                            setMessage(err.message, "");
                          }
                        }}
                      >
                        {s.status === "active" ? "Suspend" : "Reactivate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    );
  }

  function renderAudit() {
    const eventTypes = Array.from(new Set(auditEvents.map((e) => e.eventType))).sort();
    return (
      <div className="admin-section">
        <Card>
          <h3>Audit log</h3>
          <div className="admin-filters">
            <select
              value={auditFilters.eventType}
              onChange={(e) => setAuditFilters({ ...auditFilters, eventType: e.target.value })}
            >
              <option value="">All event types</option>
              {eventTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <select
              value={auditFilters.status}
              onChange={(e) => setAuditFilters({ ...auditFilters, status: e.target.value })}
            >
              <option value="">All statuses</option>
              <option value="success">Success</option>
              <option value="failure">Failure</option>
            </select>
            <button className="btn btn-primary" onClick={loadAudit}>
              Refresh
            </button>
            <button className="btn btn-ghost" onClick={downloadAuditCsv}>
              Download CSV
            </button>
          </div>

          {auditEvents.length === 0 ? (
            <p>No audit events.</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Event</th>
                  <th>Entity</th>
                  <th>Summary</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {auditEvents.map((e) => (
                  <tr key={e.id}>
                    <td>{formatDate(e.createdAt)}</td>
                    <td>
                      {e.actorName || "System"}
                      <br />
                      <small>{e.actorRole}</small>
                    </td>
                    <td>{e.eventType}</td>
                    <td>
                      {e.entityType}
                      <br />
                      <small>{formatKeyShort(e.entityId)}</small>
                    </td>
                    <td>{e.summary}</td>
                    <td>
                      <Badge type={e.status === "success" ? "success" : "danger"}>
                        {e.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="main admin-dashboard">
      <div className="view-tabs module-tabs">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            className={`view-tab module-tab ${activeTab === tab.id ? "active" : ""}`}
            onClick={() => {
              clearMessages();
              setActiveTab(tab.id);
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {error && <div className="error-msg admin-banner">{error}</div>}
      {info && <div className="info-msg admin-banner">{info}</div>}
      {loading && <div className="admin-loading">Loading...</div>}

      <div className="admin-content">
        {activeTab === "overview" && renderOverview()}
        {activeTab === "keys" && renderKeys()}
        {activeTab === "users" && renderUsers()}
        {activeTab === "schools" && renderSchools()}
        {activeTab === "audit" && renderAudit()}
      </div>
    </div>
  );
}
