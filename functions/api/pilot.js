// =============================================================================
// XYNTRIQ - pilot inquiry endpoint        (functions/api/pilot.js)
// -----------------------------------------------------------------------------
// POST /api/pilot  <-  /pilot and /pilot-inquiry
//
// BUSINESS EMAIL ONLY. Three layers, cheapest first:
//   1. syntax              - must look like an address at all
//   2. provider blocklist   - gmail/outlook/yahoo/icloud/qq/163... and ccTLD
//                             variants like gmail.com.in or outlook.com.in
//   3. domain existence     - DNS MX lookup; a domain that does not resolve is
//                             rejected ("if that is not a domain, do not accept")
//
// Delivery is CONFIG-DRIVEN, so the same code works once credentials exist:
//   RESEND_API_KEY + PILOT_TO            -> email notification
//   PILOT_CC                             -> extra recipients copied on every
//                                           enquiry (comma-separated; default
//                                           nitesh@xyntriq.in). A CC that fails
//                                           is dropped and the mail is re-sent
//                                           without it, so a lead is never lost.
//   SUPABASE_URL + SUPABASE_SERVICE_KEY  -> saved row in pilot_inquiries
// Both set = email + saved copy. Neither = 503, and the page falls back to a
// prefilled mailto so an enquiry is never silently lost.
// =============================================================================

const LIMITS = {
  name: 120, email: 200, company: 160, track: 80,
  region: 80, timeline: 80, volume: 200, details: 4000,
};

const EMAIL_RE = /^[^\s@<>()",;]+@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

// Consumer / free / disposable mail providers. Matched as whole-domain or
// domain + suffix, so gmail.com.in and outlook.com.in are caught too.
const BLOCKED = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.in", "hotmail.com",
  "hotmail.in", "hotmail.co.uk", "live.com", "live.in", "msn.com", "yahoo.com",
  "yahoo.in", "yahoo.co.in", "yahoo.co.uk", "yahoo.com.br", "yahoo.com.mx",
  "yahoo.es", "yahoo.fr", "ymail.com", "rocketmail.com", "icloud.com",
  "me.com", "mac.com", "aol.com", "gmx.com", "gmx.net", "mail.com",
  "zoho.com", "protonmail.com", "proton.me", "tutanota.com", "yandex.com",
  "yandex.ru", "mail.ru", "inbox.ru", "list.ru", "bk.ru", "qq.com",
  "foxmail.com", "163.com", "126.com", "sina.com", "sohu.com",
  "rediffmail.com", "sify.com", "indiatimes.com", "naver.com", "daum.net",
  "hanmail.net", "web.de", "freenet.de", "orange.fr", "wanadoo.fr",
  "laposte.net", "libero.it", "virgilio.it", "terra.com.br", "uol.com.br",
  "bol.com.br", "ig.com.br", "globo.com", "aliyun.com", "msn.cn",
  // disposable
  "mailinator.com", "tempmail.com", "temp-mail.org", "guerrillamail.com",
  "10minutemail.com", "yopmail.com", "trashmail.com", "getnada.com",
  "maildrop.cc", "sharklasers.com", "dispostable.com", "throwawaymail.com",
]);

function clean(v, max) {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function fail(reason, message, status = 400) {
  return Response.json({ ok: false, reason, message }, { status });
}

function isBlockedProvider(domain) {
  const d = domain.toLowerCase().replace(/\.$/, "");
  for (const b of BLOCKED) {
    if (d === b || d.endsWith("." + b) || d.startsWith(b + ".")) return true;
  }
  return false;
}

// Reject only when DNS says the domain does not exist (NXDOMAIN). Anything
// inconclusive - timeout, blocked, no MX record - fails OPEN so a real
// prospect on an odd mail setup is never turned away by our own outage.
async function domainExists(domain) {
  try {
    const r = await fetch(
      "https://dns.google/resolve?name=" + encodeURIComponent(domain) + "&type=MX",
      { signal: AbortSignal.timeout(2500), headers: { accept: "application/dns-json" } },
    );
    if (!r.ok) return true;
    const j = await r.json();
    return j.Status !== 3;
  } catch {
    return true;
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let raw;
  try {
    raw = await request.json();
  } catch {
    return fail("malformed", "That request could not be read.");
  }
  if (!raw || typeof raw !== "object") return fail("malformed", "That request could not be read.");

  // Honeypot - answer 200 so a bot learns nothing, deliver nothing.
  if (clean(raw.website, 100)) return Response.json({ ok: true });

  const f = {};
  for (const k of Object.keys(LIMITS)) f[k] = clean(raw[k], LIMITS[k]);

  // ---- validation -----------------------------------------------------------
  if (!f.email || !EMAIL_RE.test(f.email)) {
    return fail("invalid_email", "Enter a valid email address.");
  }
  const domain = f.email.split("@")[1].toLowerCase();
  if (isBlockedProvider(domain)) {
    return fail(
      "personal_email",
      "Please use your company email address. Gmail, Outlook, Yahoo and other personal inboxes are not accepted for pilot enquiries.",
    );
  }
  if (!(await domainExists(domain))) {
    return fail(
      "unknown_domain",
      "That email domain does not appear to exist. Check the address, or use your company email.",
    );
  }
  if (!f.name) return fail("missing_name", "Your name is required.");
  if (!f.company) return fail("missing_company", "Your company name is required.");
  if (!f.track) return fail("missing_track", "Tell us what you need.");

  // ---- delivery -------------------------------------------------------------
  const resendKey = env.RESEND_API_KEY;
  const sbUrl = env.SUPABASE_URL;
  const sbKey = env.SUPABASE_SERVICE_KEY;

  if (!resendKey && !(sbUrl && sbKey)) {
    return Response.json({ ok: false, reason: "not_configured" }, { status: 503 });
  }

  const to = env.PILOT_TO || "sales@xyntriq.in";
  const from = env.PILOT_FROM || "XYNTRIQ Desk <desk@xyntriq.in>";
  // Everyone who must see every enquiry. Comma-separated in PILOT_CC; defaults
  // to Nitesh. Junk entries are dropped rather than failing the whole send.
  const cc = String(env.PILOT_CC || "nitesh@xyntriq.in")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => EMAIL_RE.test(s) && !isBlockedProvider(s.split("@")[1] || "") && s.toLowerCase() !== to.toLowerCase());
  const receivedAt = new Date().toISOString();
  const results = { email: "skipped", cc: "skipped", store: "skipped" };

  if (resendKey) {
    const rows = [
      ["Name", f.name],
      ["Company", f.company],
      ["Business email", f.email],
      ["Needs", f.track],
      ["Region", f.region],
      ["Timeline", f.timeline],
      ["Volume / hours", f.volume],
    ].filter(([, v]) => v);

    const text =
      "New pilot enquiry\n\n" +
      rows.map(([k, v]) => `${k}: ${v}`).join("\n") +
      (f.details ? `\n\nBrief:\n${f.details}` : "") +
      `\n\nReceived: ${receivedAt}`;

    const html =
      `<h2 style="margin:0 0 16px;font:600 18px system-ui">New pilot enquiry</h2>` +
      `<table style="font:14px system-ui;border-collapse:collapse">` +
      rows.map(([k, v]) =>
        `<tr><td style="padding:4px 16px 4px 0;color:#666">${escapeHtml(k)}</td>` +
        `<td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`).join("") +
      `</table>` +
      (f.details ? `<p style="font:14px system-ui;white-space:pre-wrap;margin-top:16px">${escapeHtml(f.details)}</p>` : "") +
      `<p style="font:12px system-ui;color:#888;margin-top:20px">Received ${escapeHtml(receivedAt)} · via xyntriq.in</p>`;

    const message = {
      from,
      to: [to],
      reply_to: f.email,
      subject: `Pilot enquiry — ${f.company}${f.region ? ` · ${f.region}` : ""}`,
      text,
      html,
    };

    const send = async (payload) => {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return r.ok ? "sent" : `failed_${r.status}`;
    };

    try {
      // Lead copy goes to sales@ with Nitesh in CC. If that send is refused for
      // any reason (a bad CC, a bounced copy address), send again WITHOUT the
      // CC so the enquiry still reaches sales@ - a lead is never held hostage
      // to the copy recipient.
      if (cc.length) {
        const first = await send({ ...message, cc });
        if (first === "sent") {
          results.email = "sent";
          results.cc = "sent";
        } else {
          results.cc = first;
          results.email = await send(message);
        }
      } else {
        results.email = await send(message);
      }
    } catch {
      if (results.email !== "sent") results.email = "failed_network";
    }
  }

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
          name: f.name,
          company: f.company,
          email: f.email,
          track: f.track,
          region: f.region || null,
          timeline: f.timeline || null,
          volume: f.volume || null,
          details: f.details || null,
          source: request.headers.get("Referer") || null,
          received_at: receivedAt,
        }),
      });
      results.store = r.ok ? "saved" : `failed_${r.status}`;
    } catch {
      results.store = "failed_network";
    }
  }

  if (!(results.email === "sent" || results.store === "saved")) {
    return Response.json({ ok: false, reason: "delivery_failed", detail: results }, { status: 502 });
  }
  return Response.json({ ok: true, detail: results });
}
