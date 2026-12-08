// Edge Function: mayar-webhook (tanpa verifikasi JWT)
// Mayar memanggil URL ini saat ada pembayaran. Isi pesannya TIDAK dipercaya:
// fungsi ini hanya memicu pengecekan ulang semua tagihan pending ke API Mayar.
// Secret: MAYAR_API_KEY (wajib), MAYAR_BASE (opsional), WEBHOOK_TOKEN (opsional, dicocokkan dengan ?t=...)
import { createClient } from "npm:@supabase/supabase-js@2";

const BASE = Deno.env.get("MAYAR_BASE") || "https://api.mayar.id/hl/v2";
const KEY = Deno.env.get("MAYAR_API_KEY") || "";
const TOKEN = Deno.env.get("WEBHOOK_TOKEN") || "";
const adm = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (TOKEN && new URL(req.url).searchParams.get("t") !== TOKEN) return new Response("forbidden", { status: 403 });
  if (!KEY) return new Response("not configured", { status: 503 });
  const { data: os } = await adm.from("pembayaran").select("id,mayar_id,amount").eq("status", "pending")
    .gt("created_at", new Date(Date.now() - 3 * 864e5).toISOString()).not("mayar_id", "is", null).limit(50);
  let aktif = 0;
  for (const o of os || []) {
    const r = await fetch(BASE + "/payments/" + encodeURIComponent(o.mayar_id!), { headers: { Authorization: "Bearer " + KEY } });
    const j = await r.json().catch(() => ({}));
    const d = j?.data || {};
    const st = String(d.status || "").toLowerCase();
    if (r.ok && st === "paid" && Number(d.amount) >= o.amount) {
      const { data } = await adm.rpc("_aktifkan_pembayaran", { p_id: o.id });
      if (data === "ok") aktif++;
    } else if (r.ok && (st === "closed" || st === "expired")) {
      await adm.from("pembayaran").update({ status: "expired" }).eq("id", o.id).eq("status", "pending");
    }
  }
  return new Response(JSON.stringify({ ok: true, dicek: (os || []).length, aktif }), { headers: { "Content-Type": "application/json" } });
});
