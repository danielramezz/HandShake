/*
 * Small wrappers around the REST endpoints (account, users, ping).
 * The session cookie is sent automatically by the browser (same origin),
 * so no token handling is needed here.
 */

// A request on a dead Wi-Fi link must fail, not hang forever.
const TIMEOUT_MS = 8000;
const SEND_TIMEOUT_MS = 4000; // sending a message: the retransmission timeout

async function request(method, url, body, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let data = null;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: controller.signal,
    });
    try {
      data = await res.json();
    } catch (err) {
      if (res.ok) throw err; // the link died half-way through the answer: not an ACK
    }
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const error = new Error((data && data.detail) || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

export const api = {
  register: (username, displayName, password) =>
    request("POST", "/api/register", { username, display_name: displayName, password }),
  login: (username, password) => request("POST", "/api/login", { username, password }),
  logout: () => request("POST", "/api/logout"),
  me: () => request("GET", "/api/me"),
  users: () => request("GET", "/api/users"),
  /** Protocol 2 send: the JSON response is the ACK. */
  postMessage: (msg) => request("POST", "/api/messages", msg, SEND_TIMEOUT_MS),
  ping: (t, rtt) => request("POST", "/api/ping", { t, rtt }),
  /** Protocol 2 "delete for everyone": the HTTP method DELETE on the message. */
  deleteMessage: (id) => request("DELETE", `/api/messages/${id}`),
  receipt: (to, type, upTo) => request("POST", "/api/receipts", { to, type, up_to: upTo }),
  typing: (to) => request("POST", "/api/typing", { to }),
  updateProfile: (displayName, avatarHue) =>
    request("PATCH", "/api/me", { display_name: displayName, avatar_hue: avatarHue }),
};
