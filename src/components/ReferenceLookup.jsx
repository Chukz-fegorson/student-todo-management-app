import { useState } from "react";

function formatNaira(value) {
  return `N${Number(value || 0).toLocaleString()}`;
}

function formatDateTime(iso) {
  if (!iso) return "N/A";
  try {
    return new Date(iso).toLocaleString("en-NG", {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return String(iso);
  }
}

export default function ReferenceLookup({ onLookup, onBulkConfirm, onConfirmOne, busy }) {
  const [reference, setReference] = useState("");
  const [matches, setMatches] = useState([]);
  const [searching, setSearching] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function handleSearch(e) {
    e.preventDefault();
    const clean = reference.trim();
    if (!clean) return;
    setError("");
    setResult(null);
    setMatches([]);
    setSearching(true);
    try {
      const data = await onLookup(clean);
      setMatches(data);
    } catch (err) {
      setError(err.message || "Reference lookup failed.");
    } finally {
      setSearching(false);
    }
  }

  async function handleBulkConfirm() {
    const clean = reference.trim();
    if (!clean) return;
    setError("");
    setResult(null);
    setConfirming(true);
    try {
      const data = await onBulkConfirm(clean);
      setResult(data);
      setMatches((prev) =>
        prev.map((m) => {
          const wasConfirmed = data.payments.some((p) => p.id === m.id);
          return wasConfirmed ? { ...m, status: "Confirmed" } : m;
        })
      );
    } catch (err) {
      setError(err.message || "Bulk confirmation failed.");
    } finally {
      setConfirming(false);
    }
  }

  async function handleConfirmOne(payment) {
    if (!payment?.id) return;
    setError("");
    try {
      await onConfirmOne(payment.id);
      setMatches((prev) =>
        prev.map((m) => (m.id === payment.id ? { ...m, status: "Confirmed" } : m))
      );
    } catch (err) {
      setError(err.message || "Confirmation failed.");
    }
  }

  const pendingMatches = matches.filter((m) => m.status === "PendingConfirmation");
  const exactMatches = matches.filter(
    (m) => Number(m.amountNaira) === Number(m.invoiceAmountNaira)
  );

  return (
    <div className="reference-lookup">
      <form onSubmit={handleSearch} className="reference-lookup-form">
        <input
          type="text"
          className="input"
          placeholder="Enter bank transfer reference code"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          disabled={busy || searching}
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || searching || !reference.trim()}>
          {searching ? "Searching..." : "Find Payment"}
        </button>
      </form>

      {error && <div className="notif notif-urgent" style={{ marginTop: "0.5rem" }}>{error}</div>}

      {matches.length > 0 && (
        <div className="reference-lookup-results">
          <div className="reference-lookup-header">
            <span>{matches.length} match{matches.length === 1 ? "" : "es"} found</span>
            {pendingMatches.length > 0 && exactMatches.length > 0 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleBulkConfirm}
                disabled={busy || confirming}
              >
                {confirming ? "Confirming..." : `Confirm ${exactMatches.length} exact match(es)`}
              </button>
            )}
          </div>

          {result && (
            <div className="notif notif-graded" style={{ marginBottom: "0.5rem" }}>
              {result.confirmed} payment{result.confirmed === 1 ? "" : "s"} confirmed by reference.
            </div>
          )}

          <div className="calendar-list">
            {matches.map((payment) => {
              const isExact = Number(payment.amountNaira) === Number(payment.invoiceAmountNaira);
              const canConfirm = payment.status === "PendingConfirmation";
              return (
                <div key={payment.id} className="calendar-item" style={{ alignItems: "stretch", flexDirection: "column" }}>
                  <div style={{ flex: 1 }}>
                    <div className="calendar-title">
                      {payment.studentName || "Student"} | {payment.invoiceTitle}
                    </div>
                    <div className="calendar-meta">
                      <span>Amount: {formatNaira(payment.amountNaira)}</span>
                      <span>|</span>
                      <span>Invoice: {formatNaira(payment.invoiceAmountNaira || 0)}</span>
                      <span>|</span>
                      <span>Status: {payment.status}</span>
                      {!isExact && <span className="badge badge-deadline overdue">Amount mismatch</span>}
                      {isExact && <span className="badge badge-submitted">Exact match</span>}
                    </div>
                    <div className="calendar-meta">Submitted: {formatDateTime(payment.studentMarkedAt)}</div>
                    {payment.transactionReference && (
                      <div className="calendar-meta">Ref: {payment.transactionReference}</div>
                    )}
                  </div>
                  {canConfirm && (
                    <div style={{ marginTop: "0.5rem" }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => handleConfirmOne(payment)}
                      >
                        Confirm manually
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {reference.trim() && !searching && matches.length === 0 && !error && (
        <div className="empty-col" style={{ marginTop: "0.5rem" }}>
          No payments found for this reference.
        </div>
      )}
    </div>
  );
}
