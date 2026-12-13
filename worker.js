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

    // Porosia nga faqja (pa vula – vulat jepen vetëm kur kamarieri e pranon)
    if (url.pathname === "/api/order" && req.method === "POST") {
      let o;
      try { o = JSON.parse(await req.text()); } catch { return J({ error: "bad json" }, 400); }
      const id = String(o.id || "");
      if (!/^[A-Z0-9]{8}$/.test(id)) return J({ error: "id" }, 400);
      if (await S.get("o:" + id)) return J({ ok: true });
      const tel = normTel(o.tel);
      const clean = (x, n) => String(x == null ? "" : x).slice(0, n);
      const rec = {
        id, tel, emri: clean(o.emri, 80), nr: clean(o.nr, 20),
        items: (Array.isArray(o.items) ? o.items : []).slice(0, 40).map((x) => clean(x, 160)),
        pica: Math.max(0, Math.min(40, parseInt(o.pica, 10) || 0)),
        gift: !!o.gift, total: clean(o.total, 20), mode: o.mode === "pick" ? "pick" : "del",
        when: clean(o.when, 40), pay: clean(o.pay, 20), addr: clean(o.addr, 200),
        status: "pending", t: Date.now(),
      };
      await S.put("o:" + id, rec);
      return J({ ok: true });
    }
    if (url.pathname === "/api/order" && req.method === "GET") {
      const o = await S.get("o:" + String(url.searchParams.get("id") || ""));
      if (!o) return J({ error: "Porosia nuk u gjet" }, 404);
      const c = o.tel ? await S.get("c:" + o.tel) : null;
      return J({ o, vula: c ? c.vula : 0 });
    }
    if (url.pathname === "/api/accept" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return J({ error: "bad json" }, 400); }
      const lock = (await S.get("lockw")) || { n: 0, until: 0 };
      if (lock.until > Date.now()) return J({ error: "Shumë prova. Provo pas 10 minutash." }, 429);
      const code = String(b.code || "").trim();
      let w = /^\d{4}$/.test(code) ? await S.get("w:" + (await sha("w" + code))) : null;
      if (!w && (await S.get("pin")) === (await sha(code))) w = { emri: "Admin" };
      if (!w) {
        lock.n++;
        if (lock.n >= 10) { lock.n = 0; lock.until = Date.now() + 10 * 60 * 1000; }
        await S.put("lockw", lock);
        return J({ error: "Kodi i gabuar" }, 401);
      }
      if (lock.n) await S.put("lockw", { n: 0, until: 0 });
      const o = await S.get("o:" + String(b.id || ""));
      if (!o) return J({ error: "Porosia nuk u gjet" }, 404);
      if (o.status !== "pending") return J({ error: "Kjo porosi është pranuar tashmë nga " + o.by, o }, 409);
      let c = null, added = 0, redeemed = false;
      if (o.tel) {
        c = (await S.get("c:" + o.tel)) || { tel: o.tel, emri: "", vula: 0, pica: 0, dhurata: 0, first: Date.now(), last: 0 };
        if (o.emri) c.emri = o.emri;
        if (o.gift && c.vula >= 10) { c.vula -= 10; c.dhurata++; redeemed = true; }
        added = Math.max(0, o.pica - (o.gift ? 1 : 0));
        c.vula += added; c.pica += added; c.last = Date.now();
        c.ord = [o.id].concat(c.ord || []).slice(0, 30);
        await S.put("c:" + o.tel, c);
      }
      o.status = "accepted"; o.by = w.emri; o.at = Date.now(); o.added = added; o.redeemed = redeemed;
      await S.put("o:" + o.id, o);
      return J({ ok: true, o, vula: c ? c.vula : 0 });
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

    if (b.action === "waiters") {
      const m = await S.list({ prefix: "w:" });
      return J({ list: [...m.entries()].map(([k, v]) => ({ k: k.slice(2), emri: v.emri })) });
    }
    if (b.action === "waiterAdd") {
      const emri = String(b.emri || "").trim().slice(0, 40), code = String(b.code || "").trim();
      if (!emri || !/^\d{4}$/.test(code)) return J({ error: "Shkruaj emrin dhe një kod me 4 shifra" }, 400);
      const k = "w:" + (await sha("w" + code));
      if (await S.get(k)) return J({ error: "Ky kod e ka dikush tjetër – zgjidh një tjetër" }, 400);
      await S.put(k, { emri });
      return J({ ok: true });
    }
    if (b.action === "waiterDel") {
      await S.delete("w:" + String(b.k || ""));
      return J({ ok: true });
    }
    if (b.action === "orders") {
      const m = await S.list({ prefix: "o:" });
      const all = [...m.values()].sort((a, z) => z.t - a.t).slice(0, 100);
      return J({ list: all });
    }

    if (b.action === "customer") {
      const t = normTel(b.tel);
      const c = t ? await S.get("c:" + t) : null;
      const m = await S.list({ prefix: "o:" });
      const ords = [...m.values()].filter((o) => o.tel === t).sort((a, z) => z.t - a.t).slice(0, 60);
      return J({ c, orders: ords });
    }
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
