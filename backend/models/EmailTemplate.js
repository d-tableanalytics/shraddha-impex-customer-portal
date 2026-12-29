import mongoose from 'mongoose';

/**
 * Admin → Email Settings, the per-email half: the administrator's override for
 * ONE email (keys in utils/emailCatalog.js).
 *
 * No document for a key means the email is on and goes out exactly as the code
 * builds it. `subject` / `bodyText` / `bodyHtml` null means "the system's own". Only what an
 * admin actually changed is stored, so a later code change to an email's
 * wording still reaches every email nobody customised.
 */
const emailTemplateSchema = new mongoose.Schema(
  {
    portal: { type: String, required: true },
    key: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    subject: { type: String, default: null },
    bodyHtml: { type: String, default: null },
    // The admin's message as PLAIN TEXT (Email Settings' simple editor):
    // paragraphs, **bold** and {{placeholders}}, with {{details}} for the
    // tables the system builds. Takes precedence over bodyHtml.
    bodyText: { type: String, default: null },
    recipients: {
      // false drops the company Cc addresses (company mailbox + always-Cc) from this email.
      includeCompanyCc: { type: Boolean, default: true },
      // Copied on every send of this email, after the blocklist.
      extraCc: { type: [String], default: [] },
    },
    version: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

emailTemplateSchema.index({ portal: 1, key: 1 }, { unique: true });

const EmailTemplate = mongoose.models.EmailTemplate || mongoose.model('EmailTemplate', emailTemplateSchema);
export default EmailTemplate;
