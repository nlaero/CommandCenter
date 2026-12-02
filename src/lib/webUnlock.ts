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

/** Masked password dialog — never use window.prompt (shows clear text). */
function askPasswordMasked(reason: string): Promise<string | null> {
  return new Promise((resolve) => {
    const existing = document.querySelector(".web-unlock-root");
    if (existing) existing.remove();

    const root = document.createElement("div");
    root.className = "web-unlock-root";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "web-unlock-title");

    root.innerHTML = `
      <div class="web-unlock-backdrop" data-web-unlock-cancel></div>
      <form class="web-unlock-card" autocomplete="off">
        <h2 id="web-unlock-title">Admin unlock</h2>
        <p class="web-unlock-reason"></p>
        <label class="web-unlock-field" for="web-unlock-password">
          <span>Password</span>
          <input
            id="web-unlock-password"
            name="password"
            type="password"
            autocomplete="current-password"
            spellcheck="false"
            required
          />
        </label>
        <p class="web-unlock-error" hidden></p>
        <div class="web-unlock-actions">
          <button type="button" class="btn" data-web-unlock-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">Unlock</button>
        </div>
      </form>
    `;

    const reasonEl = root.querySelector(".web-unlock-reason");
    if (reasonEl) reasonEl.textContent = reason;

    const form = root.querySelector("form");
    const input = root.querySelector<HTMLInputElement>("#web-unlock-password");
    const errorEl = root.querySelector<HTMLElement>(".web-unlock-error");

    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKey);
      root.remove();
      resolve(value);
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(null);
      }
    };

    root.querySelectorAll("[data-web-unlock-cancel]").forEach((el) => {
      el.addEventListener("click", () => finish(null));
    });

    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = input?.value ?? "";
      if (!value.trim()) {
        if (errorEl) {
          errorEl.hidden = false;
          errorEl.textContent = "Enter the admin password.";
        }
        input?.focus();
        return;
      }
      finish(value);
    });

    document.addEventListener("keydown", onKey);
    document.body.appendChild(root);
    requestAnimationFrame(() => input?.focus());
  });
}

/** Prompt for the shared admin password when Settings / layout edits need it. */
export async function ensureWebUnlock(reason: string): Promise<boolean> {
  if (!isPiWebBuild() || isWebUnlocked()) return true;
  const password = await askPasswordMasked(
    `${reason} Same password as /secure/ (user nlaero).`,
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
