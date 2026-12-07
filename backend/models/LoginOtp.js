import mongoose from 'mongoose';

/**
 * A one-time code issued for an email sign-in.
 *
 * ---------------------------------------------------------------------------
 * THE CODE ITSELF IS NEVER STORED
 * ---------------------------------------------------------------------------
 * `codeHash` is an HMAC of the code, keyed on a server-side secret — see
 * utils/loginOtp.js for why an HMAC rather than bcrypt, and why keyed rather
 * than plain. The six digits exist in exactly two places: the email that was
 * sent, and the few microseconds between generating and hashing them. Nothing
 * reads a code back out of this collection, because nothing can.
 *
 * ---------------------------------------------------------------------------
 * WHY A COLLECTION AND NOT A FIELD ON THE USER
 * ---------------------------------------------------------------------------
 * A `user.loginOtp` sub-document was the obvious shape and is the wrong one:
 *
 *   • An OTP is issued BEFORE anybody has authenticated. Writing it onto the
 *     user document means every unauthenticated request to the request-code
 *     endpoint writes to the account record, which is both a lock on a hot
 *     document and a way for an outsider to touch it.
 *
 *   • Codes have to expire and disappear. A TTL index does that here for free
 *     and cannot do it to a field. Without it, dead codes accumulate on the
 *     account forever, and the one guarantee this feature rests on — a code
 *     stops existing — depends on a sweep somebody has to remember to run.
 *
 *   • The attempt counter belongs to the CODE, not to the account. Hanging it
 *     off the user means a failed guess against an expired code still counts
 *     against the next one.
 *
 * APPEND-ONLY, apart from `attempts` and `consumedAt`. A code is never edited
 * into a different code; a re-send supersedes the old row rather than rewriting
 * it, so the history of what was issued stays honest for as long as the rows
 * live.
 */
const loginOtpSchema = new mongoose.Schema(
  {
    /**
     * The identity the code was issued for, lowercased.
     *
     * Carried separately from `user` because it is what the VERIFY request
     * arrives with, and matching on it means the lookup never has to resolve an
     * account before deciding whether a code exists.
     */
    email: { type: String, required: true, lowercase: true, trim: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

    /** HMAC-SHA256 of the code. See utils/loginOtp.js. */
    codeHash: { type: String, required: true },

    /**
     * When the code stops working, and when the row stops existing.
     *
     * Both, from one field: the TTL index below removes the document at this
     * instant. Expiry is still CHECKED in code rather than left to the sweep —
     * Mongo's TTL monitor runs about once a minute, so a code is readable for
     * up to a minute after it should have died, and "about a minute" is not a
     * security property.
     */
    expiresAt: { type: Date, required: true },

    /** Wrong guesses against THIS code. Capped in utils/loginOtp.js. */
    attempts: { type: Number, default: 0, min: 0 },

    /**
     * Set the instant the code is accepted, and the reason this feature can
     * promise single use: the claim is a conditional update filtered on this
     * being null, so two requests racing with the same correct code produce
     * exactly one winner.
     */
    consumedAt: { type: Date, default: null },

    /** Who asked, for the audit trail and for reading abuse after the fact. */
    requestIp: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: true, collection: 'loginotps' },
);

// The only read: the newest live code for an email.
loginOtpSchema.index({ email: 1, createdAt: -1 });
// Mongo deletes the document when `expiresAt` passes. `expireAfterSeconds: 0`
// means "at the time in the field", not "immediately".
loginOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LoginOtp = mongoose.models.LoginOtp || mongoose.model('LoginOtp', loginOtpSchema);

export default LoginOtp;
