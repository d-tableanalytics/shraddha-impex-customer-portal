import express from 'express';
import {
  login, refresh, logout, getMe, getAccessVersion, updateMe, changePassword,
  requestLoginOtp, verifyLoginOtp,
} from './auth.controller.js';
import { protect } from '../../middlewares/auth.js';
import { authorize } from '../../middlewares/rbac.js';
import {
  loginLimiter, refreshLimiter, passwordLimiter, otpRequestLimiter, otpVerifyLimiter,
} from '../../middlewares/rateLimiters.js';

const router = express.Router();

// AD-8: the limiters are targeted at authentication only. Every other portal
// route stays unthrottled, as it was.
router.post('/login', loginLimiter, login);

// Email one-time-code sign-in, alongside the password route above — not in
// place of it. Both end at the same `issueSession`; see auth.controller.js.
// Resending is the same call as requesting: the cooldown lives in the service,
// so a second route would be a second policy.
router.post('/otp/request', otpRequestLimiter, requestLoginOtp);
router.post('/otp/verify', otpVerifyLimiter, verifyLoginOtp);
router.post('/refresh', refreshLimiter, refresh);
router.post('/logout', logout);

router.get('/me', protect, getMe);
// Polled by the browser to notice access changes without a re-login.
router.get('/access-version', protect, getAccessVersion);
// Profile & Settings' Edit cell.
router.patch('/me', protect, authorize('edit_profile'), updateMe);
router.put('/me/password', protect, passwordLimiter, changePassword);

export default router;
