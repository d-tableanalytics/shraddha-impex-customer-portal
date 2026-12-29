import express from 'express';

import { protect } from '../../middlewares/auth.js';
import { authorizeModule } from '../../middlewares/rbac.js';
import { requirePortalModule } from '../../middlewares/portalGuard.js';
import {
  getOverview, updateSettings, updateReports, getTemplate, updateTemplate, resetTemplate,
  previewTemplate, sendTestEmail, getHistory,
} from './emailSettings.controller.js';

/**
 * Admin → Email Settings. Mounted at /api/v1/email-settings.
 *
 * Three gates, in order:
 *   1. the portal — this deployment must serve administration.email_settings
 *      (Customer Portal only; anywhere else every route is a 404);
 *   2. a signed-in, active account;
 *   3. the matrix cell — View to read, Edit to change, reset or send a test.
 *      Super Admin passes through the wildcard; anyone else only when the cell
 *      is ticked in Roles & Permissions.
 *
 * Writes are audited inside the controller (AuditLog + the Email Settings
 * history), with the before/after of what changed.
 */
const router = express.Router();

router.use(requirePortalModule('administration', 'email_settings'));
router.use(protect);

const canView = authorizeModule('administration', 'email_settings', 'view');
const canEdit = authorizeModule('administration', 'email_settings', 'edit');

router.get('/', canView, getOverview);
router.get('/history', canView, getHistory);
router.put('/settings', canEdit, updateSettings);
router.put('/reports', canEdit, updateReports);

router.get('/templates/:key', canView, getTemplate);
router.put('/templates/:key', canEdit, updateTemplate);
router.post('/templates/:key/reset', canEdit, resetTemplate);
// Preview renders sample data only and sends nothing, so View is enough.
router.post('/templates/:key/preview', canView, previewTemplate);
router.post('/templates/:key/test', canEdit, sendTestEmail);

export default router;
