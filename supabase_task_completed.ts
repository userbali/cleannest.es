import { serve } from "https://deno.land/std@0.192.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.6";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type"
};

const businessTimeZone = Deno.env.get("APP_TIME_ZONE") || "Atlantic/Canary";

function formatBusinessDate(value?: string | Date | null) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const parts: Record<string, string> = {};
  new Intl.DateTimeFormat("en-GB", {
    timeZone: businessTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(safeDate).forEach((part) => {
    if (part.type !== "literal") parts[part.type] = part.value;
  });
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function jsonResponse(payload: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function buildClientTaskUrl(publicSiteUrl: string, taskId: string) {
  const baseUrl = (publicSiteUrl || "https://www.cleannest.es").trim().replace(/\/+$/, "");
  return `${baseUrl}/client.html?task=${encodeURIComponent(taskId)}`;
}

function parseAmount(value: unknown) {
  if (value == null) return null;
  const raw = String(value).trim().replace(",", ".");
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return num;
}

function normalizeAddOns(raw: unknown) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((row) => {
    const label = String((row as { label?: string }).label || "").trim();
    const amount = parseAmount((row as { amount?: unknown }).amount);
    if (!label) return null;
    return { label, amount: Number.isFinite(amount) ? amount : 0 };
  }).filter(Boolean) as Array<{ label: string; amount: number }>;
}

function packInvoiceCustomerAddress(address: string | null, taxId: string | null, country: string | null) {
  const safeAddress = address || "";
  const safeTaxId = taxId || "";
  const safeCountry = country || "";
  if (!safeTaxId && !safeCountry) {
    return safeAddress || null;
  }
  return JSON.stringify({
    address: safeAddress,
    tax_id: safeTaxId,
    country: safeCountry
  });
}

function buildInvoiceItems(task: any, property: any) {
  const items: Array<{ label: string; qty: number; unit_price: number; line_total: number }> = [];
  const taskPrice = parseAmount(task && task.price);
  const propPrice = parseAmount(property && property.price);
  const basePrice = Number.isFinite(taskPrice) ? taskPrice : (Number.isFinite(propPrice) ? propPrice : null);
  if (Number.isFinite(basePrice)) {
    items.push({
      label: "Cleaning service",
      qty: 1,
      unit_price: basePrice,
      line_total: basePrice
    });
  }
  const addOns = normalizeAddOns(task && task.add_ons);
  addOns.forEach((addon) => {
    items.push({
      label: addon.label,
      qty: 1,
      unit_price: addon.amount,
      line_total: addon.amount
    });
  });
  const total = items.reduce((sum, item) => sum + (Number(item.line_total) || 0), 0);
  return { items, total };
}

async function sendCompletionEmail(
  resendKey: string,
  from: string,
  to: string,
  name: string,
  address: string,
  completedAt: string,
  taskId: string,
  publicSiteUrl: string
) {
  const safeName = name || "there";
  const safeAddress = address || "your property";
  const completedDate = formatBusinessDate(completedAt);
  const portalUrl = buildClientTaskUrl(publicSiteUrl, taskId);
  const subject = "Cleaning";
  const text = [
    `Hi ${safeName},`,
    "",
    `We wanted to let you know that the cleaning at ${safeAddress} was completed on ${completedDate}.`,
    "The completion photos are now available to view in your Clean-Nest portal.",
    "",
    "View the latest cleaning:",
    portalUrl,
    "",
    "Best regards,",
    "Clean-Nest team"
  ].join("\n");
  const safeHtmlName = escapeHtml(safeName);
  const safeHtmlAddress = escapeHtml(safeAddress);
  const safeHtmlDate = escapeHtml(completedDate);
  const safeHtmlPortalUrl = escapeHtml(portalUrl);
  const html = `
    <p>Hi ${safeHtmlName},</p>
    <p>We wanted to let you know that the cleaning at <strong>${safeHtmlAddress}</strong> was completed on ${safeHtmlDate}.</p>
    <p>The completion photos are now available to view in your Clean-Nest portal.</p>
    <p style="margin:24px 0;">
      <a href="${safeHtmlPortalUrl}" style="display:inline-block;padding:11px 18px;background:#1478c9;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:700;">View latest cleaning</a>
    </p>
    <p style="font-size:13px;color:#5f6b76;">Sign in to your Clean-Nest portal if prompted.</p>
    <p>Best regards,<br/>Clean-Nest team</p>
  `;
  const payload = {
    from,
    to: [to],
    subject,
    text,
    html
  };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendKey}`,
      "Idempotency-Key": `customer-completion/${taskId}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const msg = await res.text();
    throw new Error(`Resend error: ${msg}`);
  }
}

serve(async (req) => {
  try {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed." }, 405);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const resendKey = Deno.env.get("RESEND_API_KEY") || "";
    const resendFrom = Deno.env.get("RESEND_FROM") || "info@cleannest.es";
    const publicSiteUrl = Deno.env.get("PUBLIC_SITE_URL") || "https://www.cleannest.es";

    if (!supabaseUrl || !serviceRole || !anonKey) {
      return jsonResponse({ error: "Missing Supabase environment." }, 500);
    }

    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!jwt) {
      return jsonResponse({ error: "Unauthorized." }, 401);
    }
    const supabaseAuth = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false },
    });

    const { data: authData, error: authError } = await supabaseAuth.auth.getUser(jwt);
    if (authError || !authData?.user) {
      return jsonResponse({ error: authError?.message || "Unauthorized." }, 401);
    }

    const supabase = createClient(supabaseUrl, serviceRole, {
      auth: { persistSession: false }
    });

    const body = await req.json().catch(() => ({}));
    const taskId = body && body.task_id ? String(body.task_id) : "";
    const mode = body && body.mode ? String(body.mode) : "all";
    const manualInvoiceNumber = body && body.invoice_number ? String(body.invoice_number).trim() : "";
    const emailOnly = mode === "email";
    const invoiceOnly = mode === "invoice";
    if (!taskId) {
      return jsonResponse({ error: "task_id is required." }, 400);
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("id, tenant_id, role, is_active, email, name")
      .eq("id", authData.user.id)
      .single();
    if (profileError || !profile || !profile.is_active) {
      return jsonResponse({ error: "Profile not available." }, 403);
    }
    if (profile.role !== "admin" && !(invoiceOnly && profile.role === "staff")) {
      return jsonResponse({ error: "Forbidden." }, 403);
    }

    const { data: task, error: taskError } = await supabase
      .from("tasks")
      .select("id, tenant_id, status, completed_at, day_date, price, add_ons, invoice_id, completion_email_sent_at, property_id, property:properties(id, address, price, billing_contact_id, owner_user_id)")
      .eq("id", taskId)
      .single();
    if (taskError || !task) {
      return jsonResponse({ error: "Task not found." }, 404);
    }
    if (task.tenant_id !== profile.tenant_id) {
      return jsonResponse({ error: "Tenant mismatch." }, 403);
    }
    if (task.status !== "done") {
      return jsonResponse({ error: "Task is not completed." }, 400);
    }
    const property = task.property;
    if (!property) {
      return jsonResponse({ error: "Property not found." }, 404);
    }

    let invoiceId = task.invoice_id || null;
    let invoiceCreated = false;
    if (!emailOnly && !invoiceId) {
      if (!property.billing_contact_id) {
        return jsonResponse({ error: "Billing contact is required for this property." }, 400);
      }
      const { data: billing, error: billingError } = await supabase
        .from("billing_contacts")
        .select("id, name, email, tax_id, country, address")
        .eq("id", property.billing_contact_id)
        .single();
      if (billingError || !billing || !billing.email) {
        return jsonResponse({ error: "Billing contact email is missing." }, 400);
      }

      const completedAt = task.completed_at || new Date().toISOString();
      const issueDate = task.completed_at
        ? formatBusinessDate(task.completed_at)
        : (task.day_date || formatBusinessDate());
      if (!manualInvoiceNumber) {
        return jsonResponse({ error: "invoice_number is required for manual invoice numbering." }, 400);
      }

      const { items, total } = buildInvoiceItems(task, property);
      if (!items.length) {
        return jsonResponse({ error: "No price set for this task." }, 400);
      }

      const customerAddressPayload = packInvoiceCustomerAddress(
        billing.address || null,
        billing.tax_id || null,
        billing.country || null
      );
      const { data: invoice, error: invoiceError } = await supabase
        .from("invoices")
        .insert({
          tenant_id: task.tenant_id,
          owner_user_id: profile.id,
          property_id: property.id,
          status: "draft",
          issue_date: issueDate,
          total,
          currency: "EUR",
          invoice_number: manualInvoiceNumber,
          customer_name: billing.name || "Customer",
          customer_email: billing.email,
          customer_address: customerAddressPayload
        })
        .select("id")
        .single();
      if (invoiceError || !invoice) {
        const duplicateNumber = String(invoiceError?.code || "") === "23505"
          && String(invoiceError?.message || "").toLowerCase().includes("invoice_number");
        if (duplicateNumber) {
          return jsonResponse({ error: "Invoice number already exists." }, 409);
        }
        return jsonResponse({ error: invoiceError?.message || "Failed to create invoice." }, 500);
      }
      const itemsPayload = items.map((item) => ({
        tenant_id: task.tenant_id,
        invoice_id: invoice.id,
        label: item.label,
        qty: item.qty,
        unit_price: item.unit_price,
        line_total: item.line_total
      }));
      const { error: itemError } = await supabase.from("invoice_items").insert(itemsPayload);
      if (itemError) {
        return jsonResponse({ error: itemError.message || "Failed to save invoice items." }, 500);
      }
      await supabase.from("tasks").update({ invoice_id: invoice.id }).eq("id", task.id);
      invoiceId = invoice.id;
      invoiceCreated = true;
    }

    let emailSent = false;
    let emailSkipped = false;
    if (!invoiceOnly && !task.completion_email_sent_at) {
      if (!resendKey) {
        return jsonResponse({ error: "Missing RESEND_API_KEY." }, 500);
      }
      const { data: owner, error: ownerError } = await supabase
        .from("profiles")
        .select("id, name, email")
        .eq("id", property.owner_user_id)
        .single();
      if (ownerError || !owner || !owner.email) {
        return jsonResponse({ error: "Property owner email is missing." }, 400);
      }
      await sendCompletionEmail(
        resendKey,
        resendFrom,
        owner.email,
        owner.name || "",
        property.address || "",
        task.completed_at || new Date().toISOString(),
        task.id,
        publicSiteUrl
      );
      const { error: sentAtError } = await supabase.from("tasks")
        .update({ completion_email_sent_at: new Date().toISOString() }).eq("id", task.id);
      if (sentAtError) return jsonResponse({ error: "Could not record email delivery. Please retry." }, 500);
      emailSent = true;
    } else {
      emailSkipped = true;
    }

    return jsonResponse({
      ok: true,
      invoice_id: invoiceId,
      invoice_created: invoiceCreated,
      email_sent: emailSent,
      email_skipped: emailSkipped
    });
  } catch (e) {
    return jsonResponse({ error: e.message || String(e) }, 500);
  }
});
