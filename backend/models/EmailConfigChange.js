import mongoose from 'mongoose';

/**
 * Change history for Admin → Email Settings: one row per save, reset or test
 * send, with the before/after of what changed. Append-only — the answer to
 * "who switched the PO email off, and when".
 *
 * Kept apart from AuditLog (which also gets a row) because this one is read by
 * the Email Settings screen itself and filtered per email.
 */
const emailConfigChangeSchema = new mongoose.Schema(
  {
    portal: { type: String, required: true },
    // 'settings' | 'reports' | 'template'
    target: { type: String, required: true },
    // The email key, for target 'template'.
    key: { type: String, default: null },
    // 'update' | 'enable' | 'disable' | 'reset' | 'test'
    action: { type: String, required: true },
    summary: { type: String, default: '' },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorName: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

emailConfigChangeSchema.index({ portal: 1, createdAt: -1 });
emailConfigChangeSchema.index({ portal: 1, key: 1, createdAt: -1 });

const EmailConfigChange = mongoose.models.EmailConfigChange
  || mongoose.model('EmailConfigChange', emailConfigChangeSchema);
export default EmailConfigChange;
