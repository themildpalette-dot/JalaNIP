// Edge Function: bayar
// POST {aksi:'buat'} -> buat tagihan Mayar untuk Akses Penuh, kembalikan {link}
// POST {aksi:'cek'}  -> cek tagihan milik user ke API Mayar, aktifkan bila sudah dibayar
// Secret yang diisi sendiri di Supabase: MAYAR_API_KEY (wajib), MAYAR_BASE (opsional, default produksi)
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const BASE = Deno.env.get("MAYAR_BASE") || "https://api.mayar.id/hl/v2";
const KEY = Deno.env.get("MAYAR_API_KEY") || "";
const APP = Deno.env.get("APP_URL") || "https://jalanip.site/app.html";
const adm = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

async function mayar(path: string, init: RequestInit = {}) {
  const r = await fetch(BASE + path, { ...init, headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json", ...(init.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}

async function cekOrder(o: { id: string; mayar_id: string | null; amount: number }) {
  if (!o.mayar_id) return "pending";
  const { ok, j } = await mayar("/payments/" + encodeURIComponent(o.mayar_id));
  if (!ok) return "pending";
  const d = j?.data || {};
  const st = String(d.status || "").toLowerCase();
  if (st === "paid" && Number(d.amount) >= o.amount) {
    const { data } = await adm.rpc("_aktifkan_pembayaran", { p_id: o.id });
    return data === "ok" || data === "sudah" ? "paid" : "pending";
  }
  if (st === "closed" || st === "expired") { await adm.from("pembayaran").update({ status: "expired" }).eq("id", o.id).eq("status", "pending"); return "expired"; }
  return "pending";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!KEY) return json({ error: "Pembayaran otomatis belum diaktifkan." }, 503);
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await adm.auth.getUser(jwt);
  const user = u?.user;
  if (!user) return json({ error: "Masuk dulu." }, 401);
  const body = await req.json().catch(() => ({}));
  const { data: prof } = await adm.from("profiles").select("is_trial,akses_sampai,username,nama").eq("id", user.id).maybeSingle();
  const penuh = prof && prof.is_trial === false && prof.akses_sampai && new Date(prof.akses_sampai) > new Date("2090-01-01");

  if (body.aksi === "cek") {
    if (penuh) return json({ status: "paid" });
    const { data: os } = await adm.from("pembayaran").select("id,mayar_id,amount").eq("user_id", user.id).eq("status", "pending").order("created_at", { ascending: false }).limit(5);
    for (const o of os || []) if ((await cekOrder(o)) === "paid") return json({ status: "paid" });
    return json({ status: (os || []).length ? "pending" : "none" });
  }

  if (body.aksi === "buat") {
    if (penuh) return json({ status: "paid" });
    // pakai lagi tagihan yang masih berlaku (< 20 jam) supaya tidak dobel
    const { data: lama } = await adm.from("pembayaran").select("id,mayar_id,amount,link,created_at").eq("user_id", user.id).eq("status", "pending").not("catatan", "is", null)
      .gt("created_at", new Date(Date.now() - 20 * 3600e3).toISOString()).order("created_at", { ascending: false }).limit(1);
    if (lama && lama[0]?.link) {
      if ((await cekOrder(lama[0])) === "paid") return json({ status: "paid" });
      return json({ link: lama[0].link, amount: lama[0].amount });
    }
    const { data: pr } = await adm.rpc("promo_status");
    const amount = Number(pr && pr.sisa > 0 ? pr.harga_promo : pr?.harga_normal) || 150000;
    const uname = prof?.username || (user.email || "").replace(/@jalannip\.app$/, "");
    // data pembeli untuk halaman bayar & bukti pembayaran Mayar
    const email = String(body.email || (user.email && !/@jalannip\.app$/.test(user.email) ? user.email : "")).trim().toLowerCase();
    let hp = String(body.hp || "").replace(/\D/g, "");
    if (hp.startsWith("62")) hp = "0" + hp.slice(2);
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) return json({ error: "Isi email yang aktif untuk bukti pembayaran.", perlu: "email" }, 400);
    if (!/^08\d{8,12}$/.test(hp)) return json({ error: "Isi nomor WhatsApp yang aktif (contoh 0812xxxxxxx).", perlu: "hp" }, 400);
    const { data: row, error: e1 } = await adm.from("pembayaran").insert({ user_id: user.id, amount }).select("id").single();
    if (e1 || !row) return json({ error: "Gagal membuat tagihan." }, 500);
    const isi: Record<string, unknown> = {
      name: "Akses Penuh JalanNIP (seumur hidup)",
      amount,
      email,
      mobile: hp,
      description: `Akses Penuh JalanNIP Academy seumur hidup untuk @${uname}. Sekali bayar, bukan langganan.`,
      redirectUrl: APP + "?bayar=cek",
      expiredAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    };
    let { ok, j } = await mayar("/payments/create", { method: "POST", body: JSON.stringify(isi) });
    // sebagian akun Mayar tidak mendukung redirectUrl: ulangi tanpa itu
    if (!ok && /redirect/i.test(JSON.stringify(j))) { delete isi.redirectUrl; ({ ok, j } = await mayar("/payments/create", { method: "POST", body: JSON.stringify(isi) })); }
    const d = j?.data || {};
    if (!ok || !d.link) {
      await adm.from("pembayaran").update({ status: "gagal", catatan: JSON.stringify(j || {}).slice(0, 300) }).eq("id", row.id);
      return json({ error: "Halaman pembayaran belum bisa dibuat. Coba lagi atau hubungi admin." }, 502);
    }
    await adm.from("pembayaran").update({ mayar_id: d.id, link: d.link, catatan: (email + " " + hp).slice(0, 200) }).eq("id", row.id);
    return json({ link: d.link, amount });
  }
  return json({ error: "Aksi tidak dikenal." }, 400);
});
