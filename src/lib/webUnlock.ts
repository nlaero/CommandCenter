/** Pi-hosted web gate: viewing is open; Settings / layout edits need unlock. */

const UNLOCK_KEY = "command-center.web-unlock.v1";
const TOKEN_KEY = "command-center.web-unlock-token.v1";

export function isPiWebBuild(): boolean {
  return import.meta.env.VITE_PI_WEB === "true";
}

export function isWebUnlocked(): boolean {
  if (!isPiWebBuild()) return true;
  try {
    return sessionStorage.getItem(UNLOCK_KEY) === "1";
  } catch {
    return false;
  }
}

export function webUnlockToken(): string | null {
  if (!isPiWebBuild()) return null;
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function rememberUnlock(token: string): void {
  sessionStorage.setItem(UNLOCK_KEY, "1");
  sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearWebUnlock(): void {
  try {
    sessionStorage.removeItem(UNLOCK_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export async function unlockWeb(password: string): Promise<void> {
  const trimmed = password.trim();
  if (!trimmed) throw new Error("Enter the admin password.");
  const res = await fetch("/api/unlock", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ password: trimmed }),
  });
  const body = (await res.json().catch(() => ({}))) as { token?: string; message?: string };
  if (!res.ok || !body.token) {
    throw new Error(body.message || "Password is incorrect.");
  }
  rememberUnlock(body.token);
}

/** Prompt for the shared admin password when Settings / layout edits need it. */
export async function ensureWebUnlock(reason: string): Promise<boolean> {
  if (!isPiWebBuild() || isWebUnlocked()) return true;
  const password = window.prompt(
    `${reason}\n\nEnter the natelaero admin password (same as /secure/).`,
  );
  if (password == null) return false;
  try {
    await unlockWeb(password);
    return true;
  } catch (err) {
    window.alert(err instanceof Error ? err.message : String(err));
    return false;
  }
}

export function unlockAuthHeaders(): Record<string, string> {
  const token = webUnlockToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}
