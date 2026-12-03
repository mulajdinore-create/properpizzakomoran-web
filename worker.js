// Proper Pizza – API e vulave (kartela e besnikërisë)
// Të dhënat ruhen në një Durable Object (SQLite) te Cloudflare, falas.
import { DurableObject } from "cloudflare:workers";

const J = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

// 044 123 456 / +383 44 123 456 / 0038344123456 -> 38344123456
export function normTel(t) {
  let d = String(t || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "383" + d.slice(1);
  if (d.length < 8 || d.length > 15) return "";
  return d;
}

// Hash-i i kodit njëpërdorimësh të aktivizimit (kodi vetë nuk është në kod)
const SETUP_HASH = "00c397c6ac90cf4231ad3de739d17bebcb0b82011cb898030ba417fd4370bd50";
async function shaRaw(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pp-vula:" + s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export class Vula extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url);
    const S = this.ctx.storage;

    // Publike: klienti sheh vetëm numrin e vulave (jo emrin)
    if (url.pathname === "/api/vula" && req.method === "GET") {
      const tel = normTel(url.searchParams.get("tel"));
      if (!tel) return J({ vula: 0 });
      const c = await S.get("c:" + tel);
      return J({ vula: c ? c.vula : 0 });
    }

    if (url.pathname !== "/api/admin" || req.method !== "POST") return J({ error: "not found" }, 404);

    let b;
    try { b = await req.json(); } catch { return J({ error: "bad json" }, 400); }
    const pinHash = await S.get("pin");

    if (b.action === "status") return J({ hasPin: !!pinHash });

    if (b.action === "setup") {
      if (pinHash) return J({ error: "PIN-i është vendosur tashmë" }, 403);
      if ((await shaRaw("pp-setup:" + String(b.code || "").trim().toUpperCase())) !== SETUP_HASH)
        return J({ error: "Kodi i aktivizimit është i gabuar" }, 401);
      if (!/^\d{4,8}$/.test(b.newpin || "")) return J({ error: "PIN-i duhet 4–8 shifra" }, 400);
      await S.put("pin", await sha(b.newpin));
      return J({ ok: true });
    }

    // Mbrojtje nga provat e shumta të PIN-it
    const lock = (await S.get("lock")) || { n: 0, until: 0 };
    if (lock.until > Date.now()) return J({ error: "Shumë prova. Provo pas 10 minutash." }, 429);
    if (!pinHash || (await sha(b.pin || "")) !== pinHash) {
      lock.n++;
      if (lock.n >= 8) { lock.n = 0; lock.until = Date.now() + 10 * 60 * 1000; }
      await S.put("lock", lock);
      return J({ error: "PIN i gabuar" }, 401);
    }
    if (lock.n) await S.put("lock", { n: 0, until: 0 });

    if (b.action === "login") return J({ ok: true });

    if (b.action === "list") {
      const m = await S.list({ prefix: "c:" });
      const all = [...m.values()].sort((a, z) => (z.last || 0) - (a.last || 0));
      return J({ list: all });
    }

    const tel = normTel(b.tel);
    if (!tel) return J({ error: "Numri i telefonit nuk është i saktë" }, 400);
    const key = "c:" + tel;
    const c = (await S.get(key)) || { tel, emri: "", vula: 0, pica: 0, dhurata: 0, first: Date.now(), last: 0 };
    if (b.emri && String(b.emri).trim()) c.emri = String(b.emri).trim().slice(0, 80);

    if (b.action === "add") {
      const n = Math.max(-20, Math.min(20, parseInt(b.n, 10) || 0));
      c.vula = Math.max(0, c.vula + n);
      if (n > 0) c.pica += n;
      c.last = Date.now();
    } else if (b.action === "redeem") {
      if (c.vula < 10) return J({ error: "Ky klient ka vetëm " + c.vula + " vula", c }, 400);
      c.vula -= 10;
      c.dhurata++;
      c.last = Date.now();
    } else if (b.action === "save") {
      // vetëm emri
    } else if (b.action === "del") {
      await S.delete(key);
      return J({ ok: true });
    } else {
      return J({ error: "veprim i panjohur" }, 400);
    }
    await S.put(key, c);
    return J({ ok: true, c });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      const stub = env.VULA.get(env.VULA.idFromName("proper-pizza"));
      return stub.fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};
