import mongoose from 'mongoose';

/**
 * Admin → Email Settings, the global half: one document per portal.
 *
 * EVERY FIELD IS AN OVERRIDE. `null` (or absent) means "use what .env / the
 * code says", which is how the portal behaves on the day this ships with no
 * document at all. Keyed by `portal` because the Employee Portal shares this
 * database and must never read the Customer Portal's mail settings.
 *
 * SMTP host, user and password are deliberately NOT here. They stay in .env and
 * are never stored in, or returned by, the database.
 */
const reportSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: null },
    cron: { type: String, default: null },
    timezone: { type: String, default: null },
    to: { type: String, default: null },
    cc: { type: [String], default: null },
    alertTo: { type: String, default: null },
    format: { type: String, enum: ['xlsx', 'pdf', 'both', null], default: null },
  },
  { _id: false },
);

const emailSettingSchema = new mongoose.Schema(
  {
    portal: { type: String, required: true, unique: true },
    // Kill-switch for every email except the locked ones (sign-in code).
    masterEnabled: { type: Boolean, default: true },
    // Display name on the From line. The ADDRESS always comes from EMAIL_FROM.
    senderName: { type: String, default: null },
    // Replace the BOOKING_CC_EMAILS / ALWAYS_CC_EMAILS / SUPPORT_TEAM_EMAILS lists.
    companyCc: { type: [String], default: null },
    alwaysCc: { type: [String], default: null },
    supportTeam: { type: [String], default: null },
    // ADDED to the blocklist. The .env/code blocklist is a floor the UI cannot lower.
    blocked: { type: [String], default: [] },
    // The header and footer every email is wrapped in.
    shell: {
      headerTitle: { type: String, default: null },
      footerText: { type: String, default: null },
      brandColor: { type: String, default: null },
    },
    reports: {
      inventory: { type: reportSchema, default: () => ({}) },
      history: { type: reportSchema, default: () => ({}) },
    },
    version: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

const EmailSetting = mongoose.models.EmailSetting || mongoose.model('EmailSetting', emailSettingSchema);
export default EmailSetting;
