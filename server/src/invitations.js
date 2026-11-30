import { hashSecret, newId, newSecret } from "./security.js";

export class HttpError extends Error {
  constructor(httpStatus, code, extra = {}) {
    super(code);
    this.httpStatus = httpStatus;
    this.code = code;
    this.extra = extra;
  }
}

// Wird ausschließlich über die Vermieter-Aktion "Zu MietSort einladen" aufgerufen,
// nie automatisch nach einem Import.
export async function createInvitation(db, config, { landlordId, applicationId, fetchImpl = fetch, logger }) {
  const application = db.prepare(`
    SELECT a.id, a.applicant_id, ap.email AS applicant_email, l.title AS listing_title
    FROM applications a
    JOIN applicants ap ON ap.id = a.applicant_id
    JOIN listings l ON l.id = a.listing_id
    WHERE a.id = ? AND a.landlord_id = ?`).get(applicationId, landlordId);
  if (!application) throw new HttpError(404, "application_not_found");
  if (!application.applicant_email) throw new HttpError(409, "applicant_email_missing");

  const now = new Date();
  const active = db.prepare(`
    SELECT id FROM invitations
    WHERE application_id = ? AND status IN ('prepared', 'sent') AND expires_at > ?`).get(applicationId, now.toISOString());
  if (active) throw new HttpError(409, "invitation_already_active", { invitationId: active.id });

  const token = newSecret(32);
  const invitation = {
    id: newId(),
    expiresAt: new Date(now.getTime() + config.invitationTtlHours * 3600 * 1000).toISOString()
  };
  db.prepare(`INSERT INTO invitations
    (id, landlord_id, application_id, applicant_id, token_hash, status, delivery_mode, expires_at, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?)`)
    .run(invitation.id, landlordId, applicationId, application.applicant_id, hashSecret(token),
      config.invitationDeliveryMode, invitation.expiresAt, landlordId, now.toISOString());

  const inviteUrl = `${config.publicAppUrl}/#einladung/${token}`;

  if (config.invitationDeliveryMode === "disabled") {
    logger?.info("invitation.prepared", { invitationId: invitation.id, deliveryMode: "disabled" });
    // Kein Versand. Der Link wird nur dem Vermieter zum Testen zurückgegeben.
    return { status: "prepared", invitationId: invitation.id, expiresAt: invitation.expiresAt, deliveryMode: "disabled", inviteUrl };
  }

  const recipient = config.invitationTestRecipient || application.applicant_email;
  try {
    const response = await fetchImpl(config.invitationWebhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.invitationWebhookToken ? { authorization: `Bearer ${config.invitationWebhookToken}` } : {})
      },
      body: JSON.stringify({
        type: "mietsort.invitation",
        invitationId: invitation.id,
        to: recipient,
        testMode: Boolean(config.invitationTestRecipient),
        listingTitle: application.listing_title,
        inviteUrl,
        expiresAt: invitation.expiresAt
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`webhook_http_${response.status}`);
    const sentAt = new Date().toISOString();
    db.prepare("UPDATE invitations SET status = 'sent', sent_at = ? WHERE id = ?").run(sentAt, invitation.id);
    logger?.info("invitation.sent", { invitationId: invitation.id, testMode: Boolean(config.invitationTestRecipient) });
    return { status: "sent", invitationId: invitation.id, expiresAt: invitation.expiresAt, sentAt, deliveryMode: "webhook" };
  } catch (error) {
    const code = String(error.message || "").startsWith("webhook_http_") ? error.message : "webhook_unreachable";
    db.prepare("UPDATE invitations SET status = 'failed', last_error = ? WHERE id = ?").run(code, invitation.id);
    logger?.error("invitation.failed", { invitationId: invitation.id, error: code });
    throw new HttpError(502, "invitation_delivery_failed", { invitationId: invitation.id });
  }
}

export function checkInvitationToken(db, token) {
  const row = db.prepare("SELECT status, expires_at FROM invitations WHERE token_hash = ?").get(hashSecret(token));
  if (!row || row.status === "revoked" || row.status === "failed") return { status: "invalid" };
  if (row.expires_at <= new Date().toISOString()) return { status: "expired" };
  return { status: row.status === "accepted" ? "accepted" : "valid", expiresAt: row.expires_at };
}
