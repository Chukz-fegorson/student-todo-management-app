import { apiPost } from "./api";

const WEBAUTHN_CREDENTIAL_KEY = "studyflow_webauthn_credential_email";

export function isWebAuthnAvailable() {
  return (
    typeof window !== "undefined" &&
    window.PublicKeyCredential !== undefined &&
    typeof window.PublicKeyCredential === "function"
  );
}

export function hasRegisteredCredential(email) {
  if (!email || typeof window === "undefined") return false;
  const stored = window.localStorage.getItem(WEBAUTHN_CREDENTIAL_KEY);
  return stored === email;
}

export function rememberCredentialEmail(email) {
  if (typeof window === "undefined" || !email) return;
  window.localStorage.setItem(WEBAUTHN_CREDENTIAL_KEY, email);
}

export function clearCredentialEmail() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(WEBAUTHN_CREDENTIAL_KEY);
}

function base64urlToBuffer(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = atob(padded);
  const buffer = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    buffer[i] = binary.charCodeAt(i);
  }
  return buffer.buffer;
}

function bufferToBase64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeOptions(options) {
  if (options.challenge) {
    options.challenge = base64urlToBuffer(options.challenge);
  }
  if (options.user?.id) {
    options.user.id = base64urlToBuffer(options.user.id);
  }
  if (Array.isArray(options.excludeCredentials)) {
    options.excludeCredentials = options.excludeCredentials.map((cred) => ({
      ...cred,
      id: base64urlToBuffer(cred.id),
    }));
  }
  if (Array.isArray(options.allowCredentials)) {
    options.allowCredentials = options.allowCredentials.map((cred) => ({
      ...cred,
      id: base64urlToBuffer(cred.id),
    }));
  }
  return options;
}

function encodeRegistrationResponse(credential) {
  const response = credential.response;
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults?.() || {},
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      attestationObject: bufferToBase64url(response.attestationObject),
      authenticatorData: response.authenticatorData
        ? bufferToBase64url(response.authenticatorData)
        : undefined,
      transports: response.transports || [],
    },
  };
}

function encodeAuthenticationResponse(credential) {
  const response = credential.response;
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults?.() || {},
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      authenticatorData: bufferToBase64url(response.authenticatorData),
      signature: bufferToBase64url(response.signature),
      userHandle: response.userHandle ? bufferToBase64url(response.userHandle) : undefined,
    },
  };
}

export async function registerFingerprintCredential(email) {
  if (!isWebAuthnAvailable()) {
    throw new Error("Fingerprint or face unlock is not available on this device.");
  }

  const { options } = await apiPost("/auth/webauthn/register-options", {});
  const decoded = decodeOptions(options);
  const credential = await navigator.credentials.create({ publicKey: decoded });
  if (!credential) {
    throw new Error("No credential was created.");
  }

  const result = await apiPost("/auth/webauthn/register-verify", encodeRegistrationResponse(credential));
  rememberCredentialEmail(email);
  return result;
}

export async function authenticateWithFingerprint(email) {
  if (!isWebAuthnAvailable()) {
    throw new Error("Fingerprint or face unlock is not available on this device.");
  }
  if (!email) {
    throw new Error("Enter your email first.");
  }

  const { options, userId } = await apiPost("/auth/webauthn/authenticate-options", { email });
  const decoded = decodeOptions(options);
  const credential = await navigator.credentials.get({ publicKey: decoded });
  if (!credential) {
    throw new Error("No credential was selected.");
  }

  const encoded = encodeAuthenticationResponse(credential);
  encoded.userId = userId;
  return apiPost("/auth/webauthn/authenticate-verify", encoded);
}
