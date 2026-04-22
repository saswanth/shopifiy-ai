const nodemailer = require("nodemailer");

const RESEND_API_URL = "https://api.resend.com/emails";

function buildSubject(question) {
  const trimmed = String(question || "");
  const preview = trimmed.slice(0, 60);
  const suffix = trimmed.length > 60 ? "..." : "";
  return `Shopify Agent Response - "${preview}${suffix}"`;
}

function buildHtml({ age, question, answer }) {
  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: auto; padding: 24px; background: #f9f5ef; border-radius: 12px;">
      <h2 style="color: #ed6a2c; margin-top: 0;">Shopify Agent Response</h2>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px;">
        <tr>
          <td style="padding: 6px 12px; background: #fff3ea; border-radius: 6px; font-weight: bold; width: 100px;">User Age</td>
          <td style="padding: 6px 12px;">${age}</td>
        </tr>
        <tr>
          <td style="padding: 6px 12px; background: #fff3ea; border-radius: 6px; font-weight: bold;">Question</td>
          <td style="padding: 6px 12px;">${question}</td>
        </tr>
      </table>
      <div style="background: #fff; border: 1px solid #e0e0e0; border-radius: 8px; padding: 16px; white-space: pre-wrap; font-size: 14px; line-height: 1.6;">
${answer}
      </div>
      <p style="color: #999; font-size: 12px; margin-top: 16px;">Sent by Shopify AI Agent - ${new Date().toISOString()}</p>
    </div>`;
}

function getEmailTarget(toOverride) {
  return toOverride || process.env.SMTP_TO || process.env.SMTP_USER;
}

function isConfiguredResend() {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM);
}

async function sendViaResend({ to, subject, html }) {
  const response = await fetch(RESEND_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM,
      to: [to],
      subject,
      html
    })
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Resend request failed (${response.status}): ${details}`);
  }

  return { sent: true, to, provider: "resend" };
}

function createTransport() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!host || !user || !pass) {
    return null;
  }

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass }
  });
}

async function sendEmail({ to, subject, html }) {
  if (!to) {
    return { skipped: true, reason: "Email recipient is not configured" };
  }

  if (isConfiguredResend()) {
    try {
      return await sendViaResend({ to, subject, html });
    } catch (error) {
      const transport = createTransport();
      if (!transport) {
        return {
          skipped: true,
          reason: `Resend failed and SMTP is not configured: ${error.message}`
        };
      }
    }
  }

  const transport = createTransport();
  if (!transport) {
    return {
      skipped: true,
      reason: "No email transport configured. Set RESEND_API_KEY+RESEND_FROM or SMTP settings."
    };
  }

  await transport.sendMail({
    from: process.env.SMTP_FROM || `"Shopify AI Agent" <${process.env.SMTP_USER}>`,
    to,
    subject,
    html
  });

  return { sent: true, to, provider: "smtp" };
}

async function sendResponseEmail({ age, question, answer, to: toOverride }) {
  const to = getEmailTarget(toOverride);
  const subject = buildSubject(question);
  const html = buildHtml({ age, question, answer });

  return sendEmail({ to, subject, html });
}

function buildHelpDeskSubject(ticket) {
  return `Helpdesk Ticket Received - ${ticket.id}`;
}

function buildHelpDeskHtml(ticket) {
  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: auto; padding: 24px; background: #f9f5ef; border-radius: 12px;">
      <h2 style="color: #ed6a2c; margin-top: 0;">We Received Your Helpdesk Ticket</h2>
      <p style="margin: 0 0 16px;">Hi ${ticket.name}, thanks for contacting support. Your request has been logged and our team will follow up soon.</p>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px;">
        <tr>
          <td style="padding: 6px 12px; background: #fff3ea; border-radius: 6px; font-weight: bold; width: 130px;">Ticket ID</td>
          <td style="padding: 6px 12px;">${ticket.id}</td>
        </tr>
        <tr>
          <td style="padding: 6px 12px; background: #fff3ea; border-radius: 6px; font-weight: bold;">Subject</td>
          <td style="padding: 6px 12px;">${ticket.subject}</td>
        </tr>
      </table>
      <div style="background: #fff; border: 1px solid #e0e0e0; border-radius: 8px; padding: 16px; white-space: pre-wrap; font-size: 14px; line-height: 1.6;">
${ticket.message}
      </div>
      <p style="color: #999; font-size: 12px; margin-top: 16px;">Submitted at ${new Date(ticket.createdAt).toISOString()}</p>
    </div>`;
}

async function sendHelpDeskConfirmationEmail({ ticket }) {
  const to = String(ticket?.email || "").trim();
  const subject = buildHelpDeskSubject(ticket);
  const html = buildHelpDeskHtml(ticket);

  return sendEmail({ to, subject, html });
}

module.exports = { sendResponseEmail, sendHelpDeskConfirmationEmail };
