import { createClient } from "npm:@supabase/supabase-js@2.49.8";

type Notice = {
  id: string;
  task_id: string;
  completed_at: string;
  email: string;
  address: string | null;
};

function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function sendNotice(notice: Notice, apiKey: string) {
  const site = Deno.env.get("PUBLIC_SITE_URL") || "https://www.cleannest.es";
  const link = new URL("admin.html", site.replace(/\/+$/, "") + "/");
  link.searchParams.set("task", notice.task_id);
  const date = new Intl.DateTimeFormat("hu-HU", {
    timeZone: "Atlantic/Canary", dateStyle: "long", timeStyle: "short",
  }).format(new Date(notice.completed_at));
  const address = notice.address || "A kiválasztott ingatlan";
  const instruction = "Nézd át az ellenőrzőlistát és a fotókat. A takarítás részleteinél elküldheted az értesítőt a megrendelőnek.";
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `staff-completion/${notice.id}`,
    },
    body: JSON.stringify({
      from: Deno.env.get("RESEND_FROM") || "info@cleannest.es",
      to: [notice.email],
      subject: "Clean-Nest – a munkatárs lezárt egy takarítást",
      text: `${address}\nLezárva: ${date} (kanári-szigeteki idő)\n\n${instruction}\n\n${link.href}`,
      html: `<p><strong>${escapeHtml(address)}</strong><br>Lezárva: ${escapeHtml(date)} (kanári-szigeteki idő)</p><p>${instruction}</p><p><a href="${escapeHtml(link.href)}">Takarítás megnyitása</a></p>`,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const token = req.headers.get("x-dispatch-token");
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return new Response(null, { status: 403 });

  const resendKey = Deno.env.get("RESEND_API_KEY");
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!resendKey || !url || !key) return new Response(null, { status: 503 });
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc("claim_cleaning_admin_emails", { p_token: token });
  if (error) return new Response(null, { status: error.code === "42501" ? 403 : 503 });

  let failed = 0;
  for (const notice of (data || []) as Notice[]) {
    try {
      await sendNotice(notice, resendKey);
      const { error: ackError } = await db.rpc("mark_cleaning_admin_email_sent", { p_id: notice.id });
      if (ackError) throw new Error("Database acknowledgement failed");
    } catch (e) {
      failed++;
      console.error("Cleaning admin notification pending", notice.id, e instanceof Error ? e.message : "Dispatch failed");
    }
  }
  return Response.json({ failed }, { status: failed ? 503 : 200 });
});
