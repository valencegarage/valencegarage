// Valence Garage account and analytics server. Supabase Edge Function "app".
//
// One endpoint, POST { do: "<action>", ... }:
//   track            batch of anonymous usage events
//   signup           create an account with an email and password
//   delete_account   erase the caller's account and everything tied to it
//   transfer_put     park a garage under a one-time code (old address, iPhone)
//   transfer_get     collect it, which also deletes it
//   owner_setup      first sign-in for the owner, using a one-time setup code
//
// verify_jwt is off because visitors have no account. Every action does its own
// checks: an origin allowlist, per-visitor rate limits, and strict validation.
// The service role key lives only here.

import { createClient } from "npm:@supabase/supabase-js@2";

const ORIGINS = [
  "https://valencegarage.github.io",
  "https://aanyascgarg-cyber.github.io",
  "http://localhost:8317",
];

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,24}$/i;

// Only these events, with only these fields, are ever stored. What people type
// to Val, record, or photograph has no field here, so it cannot be kept.
const EVENTS: Record<string, string[]> = {
  open: ["from"], tab_time: ["tab", "s"], pick_car: ["car"], save_build: ["car"],
  delete_build: [], spec_card: ["car"], duel: [], clinic: ["tool"], xray: [], arrange: [],
  val: ["engine", "ms", "spoken"], val_apply: [], voice: [], install: [],
  signup: ["method"], signin: ["method"], moved: ["builds"], error: ["m", "f", "l", "v"],
};

const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
const int = (v: unknown, lo: number, hi: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : null;

async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Salted with the service key and the date, so it cannot be turned back into
// an address and stops matching the next day.
async function who(req: Request) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
  const day = new Date().toISOString().slice(0, 10);
  return (await sha(ip + day + Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))).slice(0, 24);
}

async function within(key: string, max: number, window: string) {
  const { data, error } = await db.rpc("hit_limit", { p_key: key, p_max: max, p_window: window });
  return !error && data === true;
}

async function caller(token: unknown) {
  if (typeof token !== "string" || token.length < 20) return null;
  const { data } = await db.auth.getUser(token);
  return data?.user ?? null;
}

class Refuse extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const actions: Record<string, (b: any, req: Request) => Promise<unknown>> = {
  async track(b, req) {
    if (!UUID.test(b.visitor) || !UUID.test(b.session) || !Array.isArray(b.events)) throw new Refuse(400, "bad batch");
    if (!(await within("t:" + (await who(req)), 240, "1 hour"))) throw new Refuse(429, "slow down");

    const events = [];
    for (const e of b.events.slice(0, 40)) {
      const allowed = e && Object.hasOwn(EVENTS, e.n) ? EVENTS[e.n] : null;
      if (!allowed) continue;
      const p: Record<string, unknown> = {};
      for (const k of allowed) {
        const v = e.p?.[k];
        if (typeof v === "string") p[k] = v.slice(0, k === "m" ? 200 : 60);
        else if (typeof v === "number" && Number.isFinite(v)) p[k] = Math.round(v);
        else if (typeof v === "boolean") p[k] = v;
      }
      if ((e.n === "tab_time" && typeof p.s !== "number") || (p.ms !== undefined && typeof p.ms !== "number")) continue;
      events.push({ n: e.n, p, ago: int(e.ago, 0, 3600) ?? 0 });
    }

    const user = b.token ? await caller(b.token) : null;
    const country = (req.headers.get("cf-ipcountry") || "").toUpperCase();
    const { error } = await db.rpc("ingest", {
      p: {
        visitor: b.visitor, session: b.session, user: user?.id ?? null,
        device: str(b.device, 12), os: str(b.os, 20), browser: str(b.browser, 20),
        w: int(b.w, 0, 20000), h: int(b.h, 0, 20000),
        country: /^[A-Z]{2}$/.test(country) && country !== "XX" ? country : str(b.region, 2),
        referrer: str(b.referrer, 80), standalone: b.standalone === true, version: str(b.version, 10), events,
      },
    });
    if (error) throw new Error(error.message);
    return { ok: true };
  },

  async signup(b, req) {
    const email = String(b.email || "").trim().toLowerCase();
    const password = String(b.password || "");
    if (!EMAIL.test(email)) throw new Refuse(400, "That email does not look right.");
    if (password.length < 8 || password.length > 72) throw new Refuse(400, "Use a password of 8 to 72 characters.");
    if (b.age !== true) throw new Refuse(400, "You need to be 13 or older to have an account.");
    if (!(await within("s:" + (await who(req)), 6, "1 hour"))) throw new Refuse(429, "Too many sign-ups from here. Try again in an hour.");
    const { data: held } = await db.from("owner_setup").select("email").eq("email", email).is("used_at", null).limit(1);
    if (held?.length) throw new Refuse(403, "This email is reserved for the owner. Use the setup link.");

    const { error } = await db.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { full_name: str(b.name, 60) || "" },
    });
    if (error) {
      if (/already|exists/i.test(error.message)) throw new Refuse(409, "There is already an account with that email. Sign in instead.");
      if (/password/i.test(error.message)) throw new Refuse(400, "Pick a stronger password.");
      throw new Error(error.message);
    }
    return { ok: true };
  },

  async delete_account(b) {
    const user = await caller(b.token);
    if (!user) throw new Refuse(401, "Sign in first.");
    // Usage rows first: deleting the account alone would only unlink them.
    const { error: e1 } = await db.from("visitors").delete().eq("user_id", user.id);
    const { error: e2 } = await db.auth.admin.deleteUser(user.id);
    if (e1 || e2) throw new Error((e1 || e2)!.message);
    return { ok: true };
  },

  async transfer_put(b, req) {
    if (!(await within("p:" + (await who(req)), 10, "1 hour"))) throw new Refuse(429, "Too many tries. Wait an hour.");
    if (!b.garage || typeof b.garage !== "object" || JSON.stringify(b.garage).length > 60_000) throw new Refuse(400, "Nothing to move.");
    const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const code = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => abc[x % abc.length]).join("");
    const { error } = await db.from("transfers").insert({ code_hash: await sha(code), payload: b.garage });
    if (error) throw new Error(error.message);
    return { code };
  },

  async transfer_get(b, req) {
    if (!(await within("g:" + (await who(req)), 12, "1 hour"))) throw new Refuse(429, "Too many tries. Wait an hour.");
    const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const { data } = await db.from("transfers").delete()
      .eq("code_hash", await sha(code)).gt("expires_at", new Date().toISOString()).select("payload").maybeSingle();
    if (!data) throw new Refuse(404, "That code is wrong, used, or older than 7 days.");
    return { garage: data.payload };
  },

  async owner_setup(b, req) {
    if (!(await within("o:" + (await who(req)), 8, "1 hour"))) throw new Refuse(429, "Too many tries. Wait an hour.");
    const password = String(b.password || "");
    if (password.length < 10 || password.length > 72) throw new Refuse(400, "Use a password of 10 to 72 characters.");
    const hash = await sha(String(b.code || ""));
    // Claim the code first, so two requests can never both use it.
    const { data: row } = await db.from("owner_setup").update({ used_at: new Date().toISOString() })
      .eq("code_hash", hash).is("used_at", null).gt("expires_at", new Date().toISOString()).select("email").maybeSingle();
    if (!row) throw new Refuse(403, "This setup link was already used or has expired.");

    let id: string | undefined;
    const made = await db.auth.admin.createUser({ email: row.email, password, email_confirm: true });
    id = made.data?.user?.id;
    if (!id) {
      // The account exists already (a reissued link): set the new password.
      const { data: p } = await db.from("profiles").select("user_id").eq("email", row.email).maybeSingle();
      id = p?.user_id;
      const reset = id ? await db.auth.admin.updateUserById(id, { password }) : null;
      if (!id || reset?.error) {
        await db.from("owner_setup").update({ used_at: null }).eq("code_hash", hash);
        throw new Refuse(400, reset?.error?.message || made.error?.message || "Could not create the account.");
      }
    }
    const { error } = await db.from("admins").upsert({ user_id: id });
    if (error) throw new Error(error.message);
    return { email: row.email };
  },
};

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") || "";
  const ok = ORIGINS.includes(origin);
  const headers: Record<string, string> = {
    "Content-Type": "application/json", "Vary": "Origin",
    ...(ok ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
    } : {}),
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers });
  if (!ok) return reply(403, { error: "origin not allowed" });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  try {
    const text = await req.text();
    if (text.length > 80_000) return reply(413, { error: "too large" });
    const body = JSON.parse(text);
    const run = body && Object.hasOwn(actions, body.do) ? actions[body.do] : null;
    if (!run) return reply(400, { error: "unknown action" });
    return reply(200, await run(body, req));
  } catch (e) {
    if (e instanceof Refuse) return reply(e.status, { error: e.message });
    console.error(e);
    return reply(500, { error: "Something went wrong on our side. Try again." });
  }
});
