import { useEffect, useState } from "react";
import {
  isPushSupported,
  requestNotificationPermission,
  subscribeToPushNotifications,
} from "../lib/pushNotifications";

export default function PushNotificationPrompt() {
  const [state, setState] = useState("checking"); // checking, hidden, prompt, subscribed, denied, error
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;

    async function check() {
      if (!(await isPushSupported())) {
        if (active) setState("hidden");
        return;
      }

      const permission = await requestNotificationPermission();
      if (permission === "denied") {
        if (active) setState("denied");
        return;
      }
      if (permission === "granted") {
        try {
          await subscribeToPushNotifications();
          if (active) setState("subscribed");
        } catch (err) {
          if (active) {
            setState("error");
            const message = err.message || "";
            if (message.includes("Cannot reach StudyFlow backend") || message.includes("DOCTYPE") || message.includes("<!")) {
              setError("StudyFlow backend is unavailable. Please try again after the server is redeployed.");
            } else {
              setError(message || "Could not enable push notifications.");
            }
          }
        }
        return;
      }
      if (active) setState("prompt");
    }

    check().catch(() => {
      if (active) setState("hidden");
    });
    return () => {
      active = false;
    };
  }, []);

  async function enable() {
    setError("");
    setLoading(true);
    try {
      const permission = await requestNotificationPermission();
      if (permission !== "granted") {
        setState("denied");
        return;
      }
      await subscribeToPushNotifications();
      setState("subscribed");
    } catch (err) {
      setState("error");
      const message = err.message || "";
      if (message.includes("Cannot reach StudyFlow backend") || message.includes("DOCTYPE") || message.includes("<!")) {
        setError("StudyFlow backend is unavailable. Please try again after the server is redeployed.");
      } else {
        setError(message || "Could not enable push notifications.");
      }
    } finally {
      setLoading(false);
    }
  }

  function dismiss() {
    setState("hidden");
  }

  if (state === "checking" || state === "hidden" || state === "subscribed" || state === "denied") {
    return null;
  }

  return (
    <div className="push-prompt">
      <div className="push-prompt-content">
        <div>
          <strong>Stay in the loop</strong>
          <p>Get alerts for assignments, fees, and school updates even when StudyFlow is closed.</p>
        </div>
        <div className="push-prompt-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={enable} disabled={loading}>
            {loading ? "Enabling..." : "Enable notifications"}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={dismiss}>
            Not now
          </button>
        </div>
      </div>
      {error && <div className="push-prompt-error">{error}</div>}
    </div>
  );
}
