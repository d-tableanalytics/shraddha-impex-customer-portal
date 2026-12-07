import { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { useNavigate } from 'react-router-dom';
import { useUserStore } from '../../store/userStore';
import { ACCOUNT_NOTICE_KEY } from '../../services/api';
import { Button } from '../../components/ui/Button';
import { Building2, Eye, EyeOff, KeyRound, Mail } from 'lucide-react';
import toast from 'react-hot-toast';

const loginSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(5, 'Password must be at least 5 characters'),
});

/** The OTP side validates one field, so it needs the rule rather than a form. */
const emailSchema = z.string().email('Enter a valid email address.');

/*
 * Mirrors OTP_LENGTH in backend/utils/loginOtp.js, and is only a FALLBACK: the
 * request response carries the real length, expiry and resend window, and this
 * screen prefers those. Policy lives on the server; what is here is what to
 * draw before the server has had a chance to say.
 */
const OTP_LENGTH = 6;
const OTP_RESEND_MS = 30 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;

export const Login = () => {
  const navigate = useNavigate();
  const { login, loginWithOtp, requestLoginOtp, loading, error } = useUserStore();
  // Reveal the typed password. Off on every mount - a revealed password must
  // never be what the next person at this machine finds on screen.
  const [showPassword, setShowPassword] = useState(false);

  /*
   * WHICH WAY IN.
   *
   * 'password' on every mount, deliberately. The password form is the one that
   * has always been here and the one most people will use; an OTP screen that
   * remembered its state would make the ordinary case the one that needs a
   * click. Within 'otp' there are two steps, because a code cannot be asked
   * for and typed at the same time.
   */
  const [mode, setMode] = useState('password');
  const [otpStep, setOtpStep] = useState('email'); // 'email' | 'code'
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpError, setOtpError] = useState('');
  const [otpNotice, setOtpNotice] = useState('');
  /** Seconds until another code may be asked for. Seeded by the SERVER. */
  const [resendIn, setResendIn] = useState(0);

  /*
   * WHY THE SESSION ENDED.
   *
   * A suspended or deactivated account is signed out mid-task by the API
   * client (services/api.js), which leaves the reason here on its way to this
   * screen. Without it the person simply finds themselves back at the login
   * form with no explanation, tries again, and is refused by credentials that
   * are perfectly correct — the account, not the password, is the problem.
   *
   * Read once and cleared, so it explains THIS sign-out and does not reappear
   * on the next visit to the login page.
   */
  const [accountNotice, setAccountNotice] = useState('');
  useEffect(() => {
    try {
      const notice = sessionStorage.getItem(ACCOUNT_NOTICE_KEY);
      if (notice) {
        setAccountNotice(notice);
        sessionStorage.removeItem(ACCOUNT_NOTICE_KEY);
      }
    } catch { /* storage unavailable — the form still works */ }
  }, []);

  /*
   * The resend countdown: one timeout that reschedules itself, rather than an
   * interval. An interval has to be cleared on exactly the right render to
   * avoid two of them racing the same counter down; a timeout keyed on the
   * current value cannot be started twice for the same second.
   */
  useEffect(() => {
    if (resendIn <= 0) return undefined;
    const id = setTimeout(() => setResendIn((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(id);
  }, [resendIn]);

  const { register, handleSubmit, getValues, formState: { errors } } = useForm({
    resolver: zodResolver(loginSchema),
  });

  const onSubmit = async (data) => {
    const success = await login(data);
    if (!success) return;

    toast.success('Login successful!');
    navigate('/');
  };

  /**
   * Move between the two ways in.
   *
   * Clears the store's `error` as well as this screen's: it is shared with the
   * password form, so a leftover "That code has expired" would otherwise greet
   * somebody who has just gone back to typing their password.
   */
  const switchMode = (next) => {
    setMode(next);
    setOtpError('');
    setOtpNotice('');
    useUserStore.setState({ error: null });
  };

  const startOtp = () => {
    // Carry across whatever has already been typed, so choosing the other way
    // in never costs the person their email address.
    setOtpEmail((current) => current || getValues('email') || '');
    setOtpStep('email');
    setOtpCode('');
    setResendIn(0);
    switchMode('otp');
  };

  /** Request a code, and — the identical call — resend one. */
  const sendCode = async (address) => {
    const email = String(address ?? '').trim();
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) {
      setOtpError(parsed.error.issues[0].message);
      return;
    }

    setOtpError('');
    setOtpNotice('');
    const result = await requestLoginOtp(email);

    if (!result.success) {
      setOtpError(result.error);
      // A refused resend still tells us when the next one is allowed, so the
      // countdown re-syncs to the server instead of guessing.
      if (result.retryInMs) setResendIn(Math.ceil(result.retryInMs / 1000));
      return;
    }

    setOtpEmail(result.email || email);
    setOtpCode('');
    setOtpStep('code');
    setResendIn(Math.ceil((result.resendInMs ?? OTP_RESEND_MS) / 1000));
    setOtpNotice(
      `We emailed a ${result.length ?? OTP_LENGTH}-digit code to ${result.email || email}. `
      + `It expires in ${Math.round((result.expiresInMs ?? OTP_TTL_MS) / 60000)} minutes.`,
    );
  };

  const onRequestCode = (e) => {
    e.preventDefault();
    sendCode(otpEmail);
  };

  const onVerifyCode = async (e) => {
    e.preventDefault();

    const digits = otpCode.replace(/\D/g, '');
    if (digits.length !== OTP_LENGTH) {
      setOtpError(`Enter the ${OTP_LENGTH}-digit code from your email.`);
      return;
    }

    setOtpError('');
    const success = await loginWithOtp({ email: otpEmail, code: digits });
    if (!success) return; // the store holds the server's reason

    toast.success('Login successful!');
    navigate('/');
  };

  const inputClass = 'w-full px-3 py-2 border border-slate-300 rounded-md shadow-sm'
    + ' placeholder-slate-400 focus:outline-none focus:ring-2 text-sm'
    + ' focus:ring-red-500 focus:border-red-500';
  const linkClass = 'text-sm font-bold text-red-600 hover:text-red-700 focus:outline-none'
    + ' focus:underline disabled:opacity-50 disabled:cursor-not-allowed';

  // One banner, whichever way in produced it. `otpError` is cleared at the top
  // of every OTP submit, so it never masks a fresher message from the server.
  const banner = otpError || error;

  const notices = (
    <>
      {accountNotice && (
        <div
          role="status"
          data-testid="account-notice"
          className="p-3 bg-warning-50 text-warning-800 text-sm rounded-md border border-warning-200 font-medium"
        >
          {accountNotice}
        </div>
      )}

      {banner && (
        <div className="p-3 bg-error-50 text-error-700 text-sm rounded-md border border-error-200 font-medium">
          {banner}
        </div>
      )}
    </>
  );

  return (
    <div>

      <h2 className="text-2xl font-black text-slate-900 mb-1">Sign in to your account</h2>
      <p className="text-sm text-slate-500 font-medium mb-8">Welcome to the Shraddha Impex Portal</p>

      {mode === 'password' && (
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
          <div>
            <label className="block text-sm font-bold text-slate-700 mb-1">Email address</label>
            <input
              {...register('email')}
              type="email"
              autoComplete="email"
              className={inputClass}
              placeholder="customer@example.com"
            />
            {errors.email && <p className="mt-1 text-xs text-error-600">{errors.email.message}</p>}
          </div>

          <div>
            <label className="block text-sm font-bold text-slate-700 mb-1">Password</label>
            <div className="relative">
              <input
                {...register('password')}
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                // pr-10 keeps the typed text from running under the button.
                className={`${inputClass} pr-10`}
              />
              {/* type="button" is load-bearing: the default inside a <form> is
                  submit, so without it the eye would try to log you in. */}
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                title={showPassword ? 'Hide password' : 'Show password'}
                className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-600 focus:outline-none focus:text-red-600 rounded-r-md"
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {errors.password && <p className="mt-1 text-xs text-error-600">{errors.password.message}</p>}
          </div>

          {notices}

          <div className="flex flex-col gap-3 pt-2">
            <Button type="submit" variant="primary" className="w-full bg-red-600 hover:bg-red-700 border-red-600" disabled={loading}>
              {loading ? 'Signing in...' : 'Sign In'}
            </Button>

            <div className="flex items-center gap-3">
              <span className="h-px flex-1 bg-slate-200" />
              <span className="text-xs font-bold uppercase tracking-wide text-slate-400">or</span>
              <span className="h-px flex-1 bg-slate-200" />
            </div>

            <button
              type="button"
              onClick={startOtp}
              className="inline-flex items-center justify-center gap-2 w-full px-3 py-2 text-sm font-bold text-slate-700 bg-white border border-slate-300 rounded-md shadow-sm hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-red-500"
            >
              <KeyRound size={16} />
              Login with OTP
            </button>
          </div>
        </form>
      )}

      {mode === 'otp' && otpStep === 'email' && (
        /* noValidate: the browser's own bubble for type="email" would pre-empt our
           message and cancel the submit, so the person would get a tooltip where
           this screen means to show a field error. */
        <form noValidate onSubmit={onRequestCode} className="space-y-6">
          <div>
            <label htmlFor="otp-email" className="block text-sm font-bold text-slate-700 mb-1">
              Email address
            </label>
            <input
              id="otp-email"
              type="email"
              autoComplete="email"
              value={otpEmail}
              onChange={(e) => setOtpEmail(e.target.value)}
              className={inputClass}
              placeholder="customer@example.com"
            />
            <p className="mt-1 text-xs text-slate-500">
              We will email you a {OTP_LENGTH}-digit code. No password needed.
            </p>
          </div>

          {notices}

          <div className="flex flex-col gap-3 pt-2">
            <Button type="submit" variant="primary" className="w-full bg-red-600 hover:bg-red-700 border-red-600" disabled={loading}>
              {loading ? 'Sending code...' : 'Send code'}
            </Button>

            <button type="button" onClick={() => switchMode('password')} className={linkClass}>
              Sign in with your password instead
            </button>
          </div>
        </form>
      )}

      {mode === 'otp' && otpStep === 'code' && (
        <form noValidate onSubmit={onVerifyCode} className="space-y-6">
          {otpNotice && (
            <div
              role="status"
              className="flex gap-2 p-3 bg-slate-50 text-slate-700 text-sm rounded-md border border-slate-200 font-medium"
            >
              <Mail size={16} className="mt-0.5 shrink-0 text-slate-400" />
              <span>{otpNotice}</span>
            </div>
          )}

          <div>
            <label htmlFor="otp-code" className="block text-sm font-bold text-slate-700 mb-1">
              Verification code
            </label>
            <input
              id="otp-code"
              // `one-time-code` is what lets a phone offer the code from the
              // email without the person retyping it.
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={OTP_LENGTH}
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ''))}
              className={`${inputClass} text-center text-lg font-mono tracking-[0.5em]`}
              placeholder="------"
            />
          </div>

          {notices}

          <div className="flex flex-col gap-3 pt-2">
            <Button type="submit" variant="primary" className="w-full bg-red-600 hover:bg-red-700 border-red-600" disabled={loading}>
              {loading ? 'Verifying...' : 'Verify & sign in'}
            </Button>

            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => sendCode(otpEmail)}
                disabled={loading || resendIn > 0}
                className={linkClass}
              >
                {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
              </button>

              <button
                type="button"
                onClick={() => { setOtpStep('email'); setOtpError(''); setOtpNotice(''); }}
                className="text-sm font-bold text-slate-500 hover:text-slate-700 focus:outline-none focus:underline"
              >
                Change email
              </button>
            </div>

            <button type="button" onClick={() => switchMode('password')} className={linkClass}>
              Sign in with your password instead
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
