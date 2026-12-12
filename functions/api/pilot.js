// =============================================================================
// XYNTRIQ - pilot inquiry endpoint        (functions/api/pilot.js)
// -----------------------------------------------------------------------------
// Accepts POSTs from /pilot and /pilot-inquiry and delivers them two ways.
// Delivery is CONFIG-DRIVEN: whatever env vars exist, get used. Nothing here
// hardcodes a vendor, so the same code works once credentials are added.
//
//   RESEND_API_KEY + PILOT_TO   -> sends an email via Resend
//   SUPABASE_URL + SUPABASE_SERVICE_KEY -> writes a row to pilot_inquiries
//
// Set BOTH for email + saved copy. Set neither and the endpoint answers 503,
// which the page turns into a prefilled mailto so an enquiry is never lost.
//
// SECURITY
//   * Only POST is handled. GET falls through to the static site.
//   * Every field is length-capped and the email is regex-checked.
//   * "website" is a honeypot: humans never see it, bots fill it. Filled =>
//     pretend success, send nothing.
//   * No secrets ever leave the server. The service key is read from env only.
// =============================================================================

const LIMITS = { email: 200, track: 80, region: 80, volume: 200, name: 120, org: 160, timeline: 120, details: 4000 };
const EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}$/;

function clean(v, max) {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function bad(msg) {
  return Response.json({ ok: false, reason: msg }, { status: 400 });
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let raw;
  try {
    raw = await request.json();
  } catch {
    return bad("Malformed request.");
  }
  if (!raw || typeof raw !== "object") return bad("Malformed request.");

  // Honeypot. Answer 200 so a bot learns nothing, but send/store nothing.
  if (clean(raw.website, 100)) return Response.json({ ok: true });

  const fields = {
    email: clean(raw.email, LIMITS.email),
    track: clean(raw.track, LIMITS.track),
    region: clean(raw.region, LIMITS.region),
    volume: clean(raw.volume, LIMITS.volume),
    name: clean(raw.name, LIMITS.name),
    org: clean(raw.org, LIMITS.org),
    timeline: clean(raw.timeline, LIMITS.timeline),
    details: clean(raw.details, LIMITS.details),
  };

  if (!fields.email || !EMAIL_RE.test(fields.email)) return bad("A valid email is required.");
  if (!fields.track) return bad("Tell us what you need.");

  const resendKey = env.RESEND_API_KEY;
  const sbUrl = env.SUPABASE_URL;
  const sbKey = env.SUPABASE_SERVICE_KEY;

  if (!resendKey && !(sbUrl && sbKey)) {
    // Nothing configured. The page falls back to a prefilled mailto.
    return Response.json({ ok: false, reason: "not_configured" }, { status: 503 });
  }

  const to = env.PILOT_TO || "sales@xyntriq.in";
  const from = env.PILOT_FROM || "XYNTRIQ Desk <desk@xyntriq.in>";
  const receivedAt = new Date().toISOString();
  const results = { email: "skipped", store: "skipped" };

  // ---- 1. Email notification ------------------------------------------------
  if (resendKey) {
    const rows = [
      ["Email", fields.email],
      ["Needs", fields.track],
      ["Region", fields.region],
      ["Volume / hours", fields.volume],
      ["Name", fields.name],
      ["Organisation", fields.org],
      ["Timeline", fields.timeline],
    ].filter(([, v]) => v);

    const text =
      `New pilot enquiry\n\n` +
      rows.map(([k, v]) => `${k}: ${v}`).join("\n") +
      (fields.details ? `\n\nBrief:\n${fields.details}` : "") +
      `\n\nReceived: ${receivedAt}`;

    const html =
      `<h2 style="margin:0 0 16px;font:600 18px system-ui">New pilot enquiry</h2>` +
      `<table style="font:14px system-ui;border-collapse:collapse">` +
      rows.map(([k, v]) =>
        `<tr><td style="padding:4px 16px 4px 0;color:#666">${escapeHtml(k)}</td>` +
        `<td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`).join("") +
      `</table>` +
      (fields.details ? `<p style="font:14px system-ui;white-space:pre-wrap;margin-top:16px">${escapeHtml(fields.details)}</p>` : "") +
      `<p style="font:12px system-ui;color:#888;margin-top:20px">Received ${escapeHtml(receivedAt)} · via xyntriq.in</p>`;

    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [to],
          reply_to: fields.email,
          subject: `Pilot enquiry — ${fields.track}${fields.region ? ` · ${fields.region}` : ""}`,
          text,
          html,
        }),
      });
      results.email = r.ok ? "sent" : `failed_${r.status}`;
    } catch {
      results.email = "failed_network";
    }
  }

  // ---- 2. Saved record ------------------------------------------------------
  if (sbUrl && sbKey) {
    try {
      const r = await fetch(`${sbUrl.replace(/\/$/, "")}/rest/v1/pilot_inquiries`, {
        method: "POST",
        headers: {
          apikey: sbKey,
          Authorization: `Bearer ${sbKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          email: fields.email,
          track: fields.track,
          region: fields.region || null,
          volume: fields.volume || null,
          name: fields.name || null,
          org: fields.org || null,
          timeline: fields.timeline || null,
          details: fields.details || null,
          source: request.headers.get("Referer") || null,
          received_at: receivedAt,
        }),
      });
      results.store = r.ok ? "saved" : `failed_${r.status}`;
    } catch {
      results.store = "failed_network";
    }
  }

  const delivered = results.email === "sent" || results.store === "saved";
  if (!delivered) {
    return Response.json({ ok: false, reason: "delivery_failed", detail: results }, { status: 502 });
  }
  return Response.json({ ok: true, detail: results });
}
