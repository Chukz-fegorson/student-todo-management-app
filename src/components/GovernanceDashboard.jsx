import { useEffect, useState } from "react";
import { apiGet } from "../lib/api";

function formatNaira(value) {
  return `N${Number(value || 0).toLocaleString()}`;
}

function useFetch(url) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        setLoading(true);
        setError("");
        const result = await apiGet(url);
        if (active) setData(result);
      } catch (err) {
        if (active) setError(err.message || "Failed to load data");
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [url]);

  return { data, loading, error };
}

function StatCard({ label, value, subtext, tone = "default" }) {
  const toneClass = tone === "danger" ? "stat-card-danger" : tone === "success" ? "stat-card-success" : "";
  return (
    <div className={`stat-card ${toneClass}`}>
      <div className="stat-card-label">{label}</div>
      <div className="stat-card-value">{value}</div>
      {subtext && <div className="stat-card-subtext">{subtext}</div>}
    </div>
  );
}

export default function GovernanceDashboard({ user }) {
  const overview = useFetch("/analytics/overview");
  const scorecard = useFetch("/analytics/scorecard?days=30");
  const defaulters = useFetch("/fees/defaulters");
  const revenue = useFetch("/fees/revenue-summary");

  const isLoading = overview.loading || scorecard.loading || defaulters.loading || revenue.loading;
  const hasError = overview.error || scorecard.error || defaulters.error || revenue.error;

  if (isLoading) {
    return (
      <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
        <div className="empty-col">Loading oversight data...</div>
      </div>
    );
  }

  if (hasError) {
    return (
      <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
        <div className="error-msg">{hasError}</div>
      </div>
    );
  }

  const feeMetrics = scorecard.data?.feeMetrics || {};
  const paidRate = feeMetrics.paidRate || 0;
  const issuedAmount = feeMetrics.issuedAmountNaira || 0;
  const paidAmount = feeMetrics.paidAmountNaira || 0;
  const outstandingAmount = Math.max(0, issuedAmount - paidAmount);

  const defaulterList = defaulters.data?.defaulters || [];
  const defaulterSummary = defaulters.data?.summary || {};

  return (
    <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
      <div className="panel-kicker">Oversight</div>
      <div className="panel-title">
        {user.role === "school" ? "School Analytics" : "Governance Dashboard"}
      </div>
      <div className="panel-copy">
        Aggregated view of schools, students, fee collection, and defaulters across your scope.
      </div>

      <div className="stats-grid">
        <StatCard label="Schools" value={overview.data?.schoolsCount || 0} subtext="In your scope" />
        <StatCard label="Students" value={overview.data?.studentsCount || 0} subtext="Enrolled learners" />
        <StatCard
          label="Collection Rate"
          value={`${paidRate}%`}
          subtext={`${feeMetrics.invoicesPaid || 0} of ${feeMetrics.invoicesIssued || 0} invoices paid`}
          tone={paidRate >= 80 ? "success" : paidRate >= 50 ? "default" : "danger"}
        />
        <StatCard label="Outstanding" value={formatNaira(outstandingAmount)} subtext="Unpaid in last 30 days" />
      </div>

      <div className="revenue-split">
        <div className="revenue-split-section">
          <h4>Top defaulters</h4>
          {defaulterList.length ? (
            <div className="calendar-list">
              {defaulterList.slice(0, 10).map((entry) => (
                <div key={entry.studentId} className="calendar-item">
                  <div>
                    <div className="calendar-title">{entry.studentName}</div>
                    <div className="calendar-meta">{entry.schoolName || "School"}</div>
                  </div>
                  <div className="calendar-value">{formatNaira(entry.totalOutstandingNaira)}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-col">No defaulters in scope.</div>
          )}
        </div>

        <div className="revenue-split-section">
          <h4>Schools by LGA</h4>
          {overview.data?.schoolsByLga?.length ? (
            <div className="calendar-list">
              {overview.data.schoolsByLga.map((entry) => (
                <div key={entry.lgaName} className="calendar-item">
                  <div>
                    <div className="calendar-title">{entry.lgaName}</div>
                    <div className="calendar-meta">
                      {entry.schoolsCount} school{entry.schoolsCount === 1 ? "" : "s"} | {entry.studentsCount} student
                      {entry.studentsCount === 1 ? "" : "s"}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-col">No LGA breakdown available.</div>
          )}
        </div>
      </div>

      <div className="revenue-recent">
        <h4>Defaulter summary</h4>
        <div className="module-highlight-row">
          <span className="module-highlight-pill">
            {defaulterSummary.totalDefaulters || 0} defaulter{defaulterSummary.totalDefaulters === 1 ? "" : "s"}
          </span>
          <span className="module-highlight-pill">
            {formatNaira(defaulterSummary.totalOutstandingNaira || 0)} total outstanding
          </span>
          <span className="module-highlight-pill">
            {defaulterSummary.overdueInvoiceCount || 0} overdue
          </span>
        </div>
      </div>
    </div>
  );
}
