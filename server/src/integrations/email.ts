import { currentOrgId } from '../db';
import { supabaseAdmin } from '../lib/supabase';
import { resolveEmailCreds } from '../lib/org-integrations';
import { renderEmail, type TemplateKey, type TemplateParams } from './email-templates';
import { isInternalTemplate, teamInboxes } from './internal-recipients';

export interface SendEmailInput {
  to: string | string[];
  subject?: string;
  html_body?: string;
  template?: TemplateKey;
  params?: Record<string, unknown>;
  attachment_path?: string; // storage path in a private bucket
  attachment_bucket?: string; // default quotation-pdfs
  attachment_url?: string; // directly fetchable url (back-compat)
  /** Prepended to the rendered/overridden subject, e.g. "Company — Site Address". */
  subject_prefix?: string;
  /** Reply-To address (e.g. the admin's email) so replies thread back to them. */
  reply_to?: string;
  /** Template-less mail addressed to a client (Compose), so it gets the archive BCC too. */
  client_facing?: boolean;
  /** Org whose provisioned Brevo creds to use; defaults to the request's org. */
  orgId?: string | null;
}

export interface SendEmailResult {
  success: boolean;
  message_id?: string;
  error?: string;
}

// Faithful port of the send-email edge function (Brevo transactional API v3).
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const { to, template, params, attachment_path, attachment_url, attachment_bucket } = input;
  let { subject, html_body } = input;

  if (!to) return { success: false, error: 'Missing "to" recipient' };

  if (template) {
    const rendered = renderEmail(template, (params ?? {}) as TemplateParams[TemplateKey]);
    html_body = rendered.html;
    subject = subject || rendered.subject;
  }
  if (!html_body) return { success: false, error: 'Nothing to send: provide a template or html_body' };

  // Prepend the project/site context (e.g. "Company — Site Address") to the subject.
  if (input.subject_prefix && subject) subject = `${input.subject_prefix} — ${subject}`;

  const orgId = input.orgId ?? currentOrgId();
  const creds = await resolveEmailCreds(orgId);
  if (!creds.api_key) return { success: false, error: 'Email is not configured for this organization' };
  const senderEmail = creds.sender_email;
  const senderName = creds.sender_name;

  let attachment: Array<{ content: string; name: string }> | undefined;
  if (attachment_path) {
    const bucket = attachment_bucket || 'quotation-pdfs';
    // Storage objects are namespaced under the org_id (see storage.routes orgScopedPath),
    // and the DB stores the logical (un-prefixed) path — so org-scope it here too, or the
    // download misses the file. Idempotent: won't double-prefix an already-scoped path.
    const scopedPath =
      orgId && attachment_path !== orgId && !attachment_path.startsWith(`${orgId}/`)
        ? `${orgId}/${attachment_path}`
        : attachment_path;
    const { data, error } = await supabaseAdmin.storage.from(bucket).download(scopedPath);
    if (error || !data) return { success: false, error: `Failed to fetch attachment ${bucket}/${scopedPath}` };
    const buffer = Buffer.from(await data.arrayBuffer());
    attachment = [{ content: buffer.toString('base64'), name: attachment_path.split('/').pop() || 'attachment.pdf' }];
  } else if (attachment_url) {
    const fileRes = await fetch(attachment_url);
    const buffer = Buffer.from(await fileRes.arrayBuffer());
    attachment = [{ content: buffer.toString('base64'), name: 'quotation.pdf' }];
  }

  // Staff-facing notifications also go to the shared team inbox, so the team
  // sees them without every alert having to name individuals. De-duplicated
  // case-insensitively in case the inbox is already an explicit recipient.
  const addressed = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (isInternalTemplate(template)) addressed.push(...(await teamInboxes(orgId)));
  const seen = new Set<string>();
  const recipients = addressed
    .filter((email) => {
      const key = email.trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((email) => ({ email: email.trim() }));
  if (recipients.length === 0) return { success: false, error: 'Missing "to" recipient' };
  const payload: Record<string, unknown> = {
    sender: { email: senderEmail, name: senderName },
    to: recipients,
    subject,
    htmlContent: html_body,
  };
  if (input.reply_to) payload.replyTo = { email: input.reply_to };
  // Client-facing mail is blind-copied to the org's archive inbox (Admin Console
  // → Email → BCC Copy To), so the firm keeps a copy of everything clients get.
  const clientFacing = template ? !isInternalTemplate(template) : !!input.client_facing;
  if (clientFacing && creds.bcc_email && !seen.has(creds.bcc_email.toLowerCase())) {
    payload.bcc = [{ email: creds.bcc_email }];
  }
  if (attachment) payload.attachment = attachment;

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': creds.api_key, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const error = await res.text();
    return { success: false, error: `Brevo error (${res.status}): ${error}` };
  }
  const data = (await res.json()) as { messageId?: string };
  return { success: true, message_id: data.messageId };
}
