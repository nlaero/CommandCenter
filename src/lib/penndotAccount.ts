/** Traffic and the PennDOT events panel share the event-feed account. */
export function usesPenndotAccount(typeId: string): boolean {
  return typeId === "traffic.roads" || typeId === "traffic.penndot";
}

/**
 * Hide the username and password fields while the Pi board is checking the server
 * account, and after that account is present. Desktop always shows the fields.
 */
export function concealPenndotLogin(typeId: string, serverAccount: boolean | null): boolean {
  return serverAccount !== false && usesPenndotAccount(typeId);
}

export function isPenndotLoginField(key: string): boolean {
  return key === "secret:penndot.username" || key === "secret:penndot.password";
}

export function serverPenndotBlurb(typeId: string, fallback: string): string {
  if (typeId === "traffic.roads") {
    return "Incidents, closures, travel delays, and road conditions around a confirmed place. Set how far the map and monitoring reach. Pennsylvania incidents, construction, road closures, and winter road conditions come from the PennDOT account on this server. Only active alerts and incidents are listed, plus a road closure PennDOT still reports as closed. Cleared, inactive, and older events stay off, including while a refresh is still loading. Public 511PA camera stills inside the same distance open from this panel.";
  }
  if (typeId === "traffic.penndot") {
    return "Incidents, construction, road closures, and winter road conditions from PennDOT, inside the distance you set. Only active alerts and incidents are listed, plus a road closure PennDOT still reports as closed. Cleared, inactive, and older events stay off, including while a refresh is still loading. This board uses the PennDOT account on the server. This panel does not open cameras.";
  }
  return fallback;
}

/** Pi web only. `{ configured: true }` means the server env account is set. Values stay on the server. */
export async function penndotServerConfigured(): Promise<boolean> {
  try {
    const response = await fetch("/api/penndot", { cache: "no-store" });
    if (!response.ok) return false;
    const body = (await response.json()) as { configured?: unknown };
    return body.configured === true;
  } catch {
    return false;
  }
}
