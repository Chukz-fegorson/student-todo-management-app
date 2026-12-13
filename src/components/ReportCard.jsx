import { useEffect, useState } from "react";
import { apiGet } from "../lib/api";

function formatNaira(value) {
  return `N${Number(value || 0).toLocaleString()}`;
}

function formatDate(iso) {
  if (!iso) return "N/A";
  try {
    return new Date(iso).toLocaleDateString("en-NG", { dateStyle: "medium" });
  } catch {
    return String(iso);
  }
}

export default function ReportCard({ user: _user }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const data = await apiGet("/fees/clearance-status");
        if (active) setStatus(data);
      } catch (err) {
        if (active) setStatus({ cleared: true, error: err.message });
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
        <div className="empty-col">Checking fee clearance...</div>
      </div>
    );
  }

  if (!status?.cleared) {
    return (
      <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
        <div className="panel-kicker">Access Restricted</div>
        <div className="panel-title">Report Card & Results</div>
        <div className="notif notif-urgent" style={{ marginTop: "0.75rem" }}>
          {status?.message || "Fee clearance is required to view report cards and exam results."}
        </div>
        {status?.blockingEnabled === false && (
          <div className="panel-copy" style={{ marginTop: "0.5rem" }}>
            Your school has not enabled blocking, but you still have outstanding fees.
          </div>
        )}
        <div className="calendar-list" style={{ marginTop: "1rem" }}>
          {(status?.blockingInvoices || []).map((invoice) => (
            <div key={invoice.id} className="calendar-item">
              <div>
                <div className="calendar-title">{invoice.title}</div>
                <div className="calendar-meta">Due: {formatDate(invoice.dueAt)} | Status: {invoice.status}</div>
              </div>
              <div className="calendar-value">{formatNaira(invoice.amountNaira)}</div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="panel panel-elevated" style={{ marginTop: "1rem" }}>
      <div className="panel-kicker">Report Card</div>
      <div className="panel-title">Results & Academic Standing</div>
      <div className="panel-copy">
        Your fee clearance is up to date. Academic results will appear here once your school publishes them.
      </div>
      <div className="empty-col" style={{ marginTop: "1rem" }}>
        No published results yet.
      </div>
    </div>
  );
}
