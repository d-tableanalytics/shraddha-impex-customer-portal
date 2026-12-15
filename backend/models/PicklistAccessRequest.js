import mongoose from 'mongoose';

/**
 * An MSIL customer's request to see a booking's picklist after its Supply Date
 * (rule: utils/picklistAccess.js).
 *
 * One request per submission, covering every SKU of the booking that was not
 * already pending or approved. Each SKU is decided on its own line: approved
 * until the end of a chosen day, or rejected.
 */
const lineSchema = new mongoose.Schema({
  skuCode: { type: String, required: true },
  status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
  // Last instant (IST) the customer may see this SKU on the picklist.
  accessUntil: { type: Date, default: null },
  reason: { type: String, default: null },
  decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  decidedByName: { type: String, default: null },
  decidedAt: { type: Date, default: null },
}, { _id: false });

const picklistAccessRequestSchema = new mongoose.Schema({
  orderId: { type: String, required: true, index: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // The Supply Date the request was made against, for the record.
  supplyDate: { type: Date, default: null },
  note: { type: String, default: null },
  requestedAt: { type: Date, default: Date.now },
  lines: { type: [lineSchema], default: [] },
  // True while any line is still Pending — what the Sales Desk counts.
  hasPending: { type: Boolean, default: true, index: true },
}, { timestamps: true });

export default mongoose.models.PicklistAccessRequest
  || mongoose.model('PicklistAccessRequest', picklistAccessRequestSchema);
