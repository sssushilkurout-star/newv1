import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const EXPO_ACCESS_TOKEN = Deno.env.get("EXPO_ACCESS_TOKEN") ?? "";

const EXPO_SEND = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";
const TOKEN_RE = /^(Expo|Exponent)PushToken\[[^\]]+\]$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLAIM_STALE_MS = 2 * 60 * 1000;
const SWEEP_WINDOW_MS = 30 * 60 * 1000;
const RECEIPT_AFTER_MS = 15 * 60 * 1000;
const TICKET_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type Notif = {
  id: string; user_id: string; type: string; title: string; body: string;
  data: Record<string, unknown> | null;
};
type Meta = { notifId: string; token: string };

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

const enc = new TextEncoder();
const sha256 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));

// constant-time comparison of SHA-256 digests (no early exit, no length leak)
async function secretOk(provided: string | null): Promise<boolean> {
  const supplied = provided?.trim() ?? "";
  if (!supplied) return false;
  const { data, error } = await db.from("nk_private_config")
    .select("value").eq("key", "push_secret").maybeSingle();
  if (error) {
    console.error("push secret lookup failed", error.message);
    return false;
  }
  // Config values may include a trailing space from SQL/manual entry.
  const expected = (data?.value ?? "").trim();
  if (expected.length < 16) return false;
  const [a, b] = await Promise.all([sha256(supplied), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function expoPost(url: string, payload: unknown) {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${EXPO_ACCESS_TOKEN}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctrl.signal });
    let body: any = null;
    try { body = await res.json(); } catch { /* ignore */ }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    console.error("expo request failed", String(e));
    return { ok: false, status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

const channelFor = (type: string) =>
  type === "offer" || type === "nearby_shop" ? "offers_v3" : "orders_v3";

async function deleteTokens(tokens: string[]) {
  for (const part of chunk(tokens, 100)) {
    const { error } = await db.from("device_push_tokens").delete().in("token", part);
    if (error) console.error("token delete failed", error.message);
  }
}

// ---------------------------------------------------------------- send
async function processNotifications(body: any) {
  let ids: string[] = Array.isArray(body?.ids)
    ? body.ids.filter((x: unknown) => typeof x === "string" && UUID_RE.test(x)).slice(0, 500)
    : [];

  if (!ids.length) {
    // sweep: unsent notifications of the last 30 minutes (safety net for failed calls)
    const since = new Date(Date.now() - SWEEP_WINDOW_MS).toISOString();
    const { data, error } = await db.from("notifications").select("id")
      .is("push_sent_at", null).gt("created_at", since)
      .order("created_at", { ascending: true }).limit(200);
    if (error) throw error;
    ids = (data ?? []).map((r: { id: string }) => r.id);
  }
  if (!ids.length) return { claimed: 0, delivered: 0 };

  // atomic claim: a single UPDATE decides which call owns each row (prevents duplicate sends)
  const stale = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
  const { data: claimedRows, error: claimErr } = await db.from("notifications")
    .update({ push_claimed_at: new Date().toISOString() })
    .in("id", ids)
    .is("push_sent_at", null)
    .or(`push_claimed_at.is.null,push_claimed_at.lt.${stale}`)
    .select("id,user_id,type,title,body,data");
  if (claimErr) throw claimErr;
  const notifs = (claimedRows ?? []) as Notif[];
  if (!notifs.length) return { claimed: 0, delivered: 0 };

  const userIds = [...new Set(notifs.map((n) => n.user_id))];
  const tokenRows: { token: string; user_id: string }[] = [];
  for (const part of chunk(userIds, 100)) {
    const { data, error } = await db.from("device_push_tokens").select("token,user_id").in("user_id", part);
    if (error) throw error;
    tokenRows.push(...(data ?? []));
  }
  const malformed = tokenRows.filter((t) => !TOKEN_RE.test(t.token)).map((t) => t.token);
  if (malformed.length) await deleteTokens(malformed);
  const byUser = new Map<string, string[]>();
  for (const t of tokenRows) {
    if (!TOKEN_RE.test(t.token)) continue;
    byUser.set(t.user_id, [...(byUser.get(t.user_id) ?? []), t.token]);
  }

  const messages: Record<string, unknown>[] = [];
  const metas: Meta[] = [];
  for (const n of notifs) {
    for (const token of byUser.get(n.user_id) ?? []) {
      messages.push({
        to: token, title: n.title, body: n.body, sound: "nearkart_notification.mp3", priority: "high",
        channelId: channelFor(n.type), ttl: 86400,
        data: { ...(n.data ?? {}), notification_id: n.id, type: n.type },
      });
      metas.push({ notifId: n.id, token });
    }
  }

  const delivered = new Set<string>();
  const badTokens = new Set<string>();
  const tickets: { ticket_id: string; token: string; notification_id: string }[] = [];

  const msgChunks = chunk(messages, 100);
  const metaChunks = chunk(metas, 100);
  for (let c = 0; c < msgChunks.length; c++) {
    const res = await expoPost(EXPO_SEND, msgChunks[c]);
    const data = res.body?.data;
    if (!res.ok || !Array.isArray(data) || data.length !== msgChunks[c].length) {
      console.error("expo send failed", res.status);
      continue; // claim is released below, the sweep retries
    }
    data.forEach((t: any, i: number) => {
      const m = metaChunks[c][i];
      if (t?.status === "ok") {
        delivered.add(m.notifId);
        if (t.id) tickets.push({ ticket_id: t.id, token: m.token, notification_id: m.notifId });
      } else {
        const code = t?.details?.error;
        if (code === "DeviceNotRegistered") badTokens.add(m.token);
        else console.error("expo ticket error", code ?? t?.message);
      }
    });
  }

  if (badTokens.size) await deleteTokens([...badTokens]);
  if (tickets.length) {
    const { error } = await db.from("push_tickets").upsert(tickets, { onConflict: "ticket_id", ignoreDuplicates: true });
    if (error) console.error("ticket save failed", error.message);
  }

  const sentIds = [...delivered];
  if (sentIds.length) {
    const { error } = await db.from("notifications")
      .update({ push_sent_at: new Date().toISOString(), push_claimed_at: null }).in("id", sentIds);
    if (error) console.error("mark sent failed", error.message);
  }
  const releaseIds = notifs.map((n) => n.id).filter((id) => !delivered.has(id));
  if (releaseIds.length) {
    const { error } = await db.from("notifications").update({ push_claimed_at: null }).in("id", releaseIds);
    if (error) console.error("release claim failed", error.message);
  }
  return {
    claimed: notifs.length, delivered: sentIds.length,
    not_delivered: releaseIds.length, removed_tokens: badTokens.size + malformed.length,
  };
}

// ------------------------------------------------------------- receipts
async function processReceipts() {
  const cutoff = new Date(Date.now() - RECEIPT_AFTER_MS).toISOString();
  const { data, error } = await db.from("push_tickets")
    .select("ticket_id,token,created_at").lt("created_at", cutoff)
    .order("created_at", { ascending: true }).limit(1000);
  if (error) throw error;
  const rows = data ?? [];
  if (!rows.length) return { checked: 0, removed_tokens: 0 };

  const res = await expoPost(EXPO_RECEIPTS, { ids: rows.map((r: any) => r.ticket_id) });
  if (!res.ok) { console.error("receipts failed", res.status); return { error: "receipts unavailable" }; }
  const receipts: Record<string, any> = res.body?.data ?? {};

  const done: string[] = [];
  const bad = new Set<string>();
  for (const r of rows as { ticket_id: string; token: string; created_at: string }[]) {
    const rc = receipts[r.ticket_id];
    if (rc) {
      if (rc.status === "error" && rc.details?.error === "DeviceNotRegistered") bad.add(r.token);
      done.push(r.ticket_id);
    } else if (Date.now() - new Date(r.created_at).getTime() > TICKET_MAX_AGE_MS) {
      done.push(r.ticket_id); // Expo keeps receipts for 24 h only
    }
  }
  if (bad.size) await deleteTokens([...bad]);
  for (const part of chunk(done, 100)) {
    const { error: e } = await db.from("push_tickets").delete().in("ticket_id", part);
    if (e) console.error("ticket cleanup failed", e.message);
  }
  return { checked: rows.length, removed_tokens: bad.size };
}

// ---------------------------------------------------------------- entry
Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!(await secretOk(req.headers.get("x-webhook-secret")))) return json({ error: "unauthorized" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  try {
    if (body?.action === "receipts") return json(await processReceipts());
    return json(await processNotifications(body));
  } catch (e) {
    console.error("send-push error", e);
    return json({ error: "internal error" }, 500);
  }
});