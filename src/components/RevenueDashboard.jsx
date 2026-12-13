import { useEffect, useMemo, useRef, useState } from "react";

function formatNaira(value) {
  return `N${Number(value || 0).toLocaleString()}`;
}

function formatMethod(method) {
  if (!method) return "Unknown";
  const map = {
    cash: "Cash",
    transfer: "Bank Transfer",
    on_platform: "Online Checkout",
    card: "Card",
    pos: "POS",
  };
  return map[method] || method.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function useAnimatedNumber(target, durationMs = 600) {
  const [displayValue, setDisplayValue] = useState(0);
  const targetRef = useRef(target);
  const displayRef = useRef(displayValue);

  useEffect(() => {
    targetRef.current = target;
  }, [target]);

  useEffect(() => {
    displayRef.current = displayValue;
  }, [displayValue]);

  useEffect(() => {
    let start = null;
    const from = displayRef.current;
    const to = Number(targetRef.current) || 0;
    const diff = to - from;
    if (diff === 0) return;

    function step(timestamp) {
      if (!start) start = timestamp;
      const progress = Math.min((timestamp - start) / durationMs, 1);
      setDisplayValue(from + diff * progress);
      if (progress < 1) {
        requestAnimationFrame(step);
      }
    }
    const id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [target, durationMs]);

  return displayValue;
}

function StatCard({ label, value, subtext, tone = "default" }) {
  const animated = useAnimatedNumber(value);
  const toneClass = tone === "danger" ? "stat-card-danger" : tone === "success" ? "stat-card-success" : "";
  return (
    <div className={`stat-card ${toneClass}`}>
      <div className="stat-card-label">{label}</div>
      <div className="stat-card-value">{formatNaira(animated)}</div>
      {subtext && <div className="stat-card-subtext">{subtext}</div>}
    </div>
  );
}

function SimpleBar({ label, value, max, color }) {
  const width = max > 0 ? `${Math.min((value / max) * 100, 100)}%` : "0%";
  return (
    <div className="revenue-bar-row">
      <div className="revenue-bar-label">{label}</div>
      <div className="revenue-bar-track">
        <div className="revenue-bar-fill" style={{ width, backgroundColor: color }} />
      </div>
      <div className="revenue-bar-value">{formatNaira(value)}</div>
    </div>
  );
}

export default function RevenueDashboard({ summary, loading, onRefresh, onPeriodChange }) {
  const [period, setPeriod] = useState({ startDate: "", endDate: "" });
  const totals = summary?.totals || {};

  const maxMethod = useMemo(() => {
    return Math.max(...(summary?.byMethod || []).map((m) => m.amountNaira || 0), 1);
  }, [summary?.byMethod]);

  const maxTrend = useMemo(() => {
    return Math.max(
      ...(summary?.monthlyTrend || []).flatMap((m) => [m.invoicedNaira || 0, m.collectedNaira || 0]),
      1
    );
  }, [summary?.monthlyTrend]);

  function handleApply() {
    if (onPeriodChange) onPeriodChange(period);
  }

  function handleReset() {
    const reset = { startDate: "", endDate: "" };
    setPeriod(reset);
    if (onPeriodChange) onPeriodChange(reset);
  }

  if (loading || !summary) {
    return (
      <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
        <div className="panel-kicker">Revenue</div>
        <div className="panel-title">Revenue Dashboard</div>
        <div className="empty-col">Loading revenue summary...</div>
      </div>
    );
  }

  return (
    <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
      <div className="panel-kicker">Revenue</div>
      <div className="panel-title">Revenue Dashboard</div>
      <div className="panel-copy">
        See what has been invoiced, collected, and is still outstanding across your school.
      </div>

      <div className="revenue-period-row">
        <input
          type="date"
          className="input"
          value={period.startDate}
          onChange={(e) => setPeriod((p) => ({ ...p, startDate: e.target.value }))}
          placeholder="Start date"
        />
        <input
          type="date"
          className="input"
          value={period.endDate}
          onChange={(e) => setPeriod((p) => ({ ...p, endDate: e.target.value }))}
          placeholder="End date"
        />
        <button type="button" className="btn btn-primary btn-sm" onClick={handleApply}>
          Apply
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={handleReset}>
          Reset
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
          Refresh
        </button>
      </div>

      <div className="stats-grid">
        <StatCard
          label="Total Invoiced"
          value={totals.totalInvoicedNaira}
          subtext={`${totals.totalInvoices || 0} invoice${totals.totalInvoices === 1 ? "" : "s"}`}
        />
        <StatCard
          label="Collected"
          value={totals.totalPaidNaira}
          subtext={`${totals.collectionRate || 0}% collection rate`}
          tone="success"
        />
        <StatCard
          label="Outstanding"
          value={totals.totalOutstandingNaira}
          subtext="Unpaid & pending confirmation"
        />
        <StatCard
          label="Overdue"
          value={totals.totalOverdueNaira}
          subtext={`${totals.overdueInvoices || 0} overdue invoice${totals.overdueInvoices === 1 ? "" : "s"}`}
          tone="danger"
        />
      </div>

      <div className="revenue-split">
        <div className="revenue-split-section">
          <h4>Collections by method</h4>
          {summary.byMethod?.length ? (
            <div className="revenue-bar-list">
              {summary.byMethod.map((entry) => (
                <SimpleBar
                  key={entry.method}
                  label={formatMethod(entry.method)}
                  value={entry.amountNaira}
                  max={maxMethod}
                  color="#4f46e5"
                />
              ))}
            </div>
          ) : (
            <div className="empty-col">No confirmed payments yet.</div>
          )}
        </div>

        <div className="revenue-split-section">
          <h4>Monthly trend</h4>
          {summary.monthlyTrend?.length ? (
            <div className="revenue-trend-list">
              {summary.monthlyTrend.map((entry) => (
                <div key={entry.month} className="revenue-trend-row">
                  <div className="revenue-trend-month">{entry.month}</div>
                  <div className="revenue-trend-bars">
                    <SimpleBar label="Invoiced" value={entry.invoicedNaira} max={maxTrend} color="#6366f1" />
                    <SimpleBar label="Collected" value={entry.collectedNaira} max={maxTrend} color="#10b981" />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-col">No monthly data yet.</div>
          )}
        </div>
      </div>

      <div className="revenue-recent">
        <h4>Recent confirmed payments</h4>
        {summary.recentPayments?.length ? (
          <div className="calendar-list">
            {summary.recentPayments.map((payment) => (
              <div key={payment.id} className="calendar-item">
                <div>
                  <div className="calendar-title">{payment.studentName || "Student"}</div>
                  <div className="calendar-meta">
                    {payment.invoiceTitle} | {formatMethod(payment.method)}
                    {payment.provider ? ` (${payment.provider})` : ""}
                  </div>
                </div>
                <div className="calendar-value">{formatNaira(payment.amountNaira)}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-col">No confirmed payments yet.</div>
        )}
      </div>
    </div>
  );
}
