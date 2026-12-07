import { useState, useRef } from 'react';
import { Card, CardContent } from '../../components/ui/Card';
import { Button } from '../../components/ui/Button';
import { User, Mail, Building, Shield, Key, Trash2, Eye, EyeOff } from 'lucide-react';
import { useUserStore } from '../../store/userStore';
import { motion } from 'framer-motion';
import toast from 'react-hot-toast';

import { ModuleInfoButton } from "../../components/common/ModuleInfoButton";
/**
 * The three boxes of the change-password form, in order.
 *
 * A list rather than three copies of the same markup: they differ only in their
 * label and their autocomplete hint, and three hand-written copies is three
 * places for the show/hide toggle or the error clearing to be forgotten in one.
 *
 * `autoComplete` matters — it is what tells a password manager which box holds
 * the old secret and which holds the new one, and without it managers offer to
 * fill all three with the current password.
 */
const PASSWORD_FIELDS = [
  { key: 'current', label: 'Current Password', autoComplete: 'current-password' },
  { key: 'next', label: 'New Password', autoComplete: 'new-password' },
  { key: 'confirm', label: 'Confirm New Password', autoComplete: 'new-password' },
];

export const Settings = () => {
  const { user, updateProfile, changePassword } = useUserStore();
  const [activeTab, setActiveTab] = useState('profile');

  /*
   * ── WHO MAY CHANGE THEIR OWN PASSWORD ────────────────────────────────────
   *
   * Everyone with an account, customers included.
   *
   * The Security tab used to be rendered only for a Super Admin, so a customer
   * signing in to the Customer Portal had no way to change the password their
   * administrator had issued them — the only route was to ask the desk to reset
   * it, which means somebody else choosing and knowing it.
   *
   * That gate was only ever on the SCREEN. `PUT /auth/me/password` has always
   * been behind `protect` alone and has always acted on `req.user.id`, so the
   * capability existed and the backend already enforces the one rule that
   * matters: you may change YOUR OWN password and nobody else's. Admin-managed
   * resets are a different route (`PUT /users/:id/password`) and are untouched.
   */
  const tabs = [
    { id: 'profile', label: 'My Profile', icon: User },
    { id: 'security', label: 'Security', icon: Shield },
  ];

  // --- Profile ---
  const [name, setName] = useState(user?.user || user?.name || '');
  const [avatar, setAvatar] = useState(user?.avatar || null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  const fileRef = useRef(null);

  const handlePhotoPick = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1024 * 1024) {
      toast.error('Please choose an image under 1 MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setAvatar(reader.result); // data URL
    reader.readAsDataURL(file);
  };

  // Clear the photo and persist immediately, so removal sticks without
  // needing a separate Save.
  const handleRemovePhoto = async () => {
    setRemovingPhoto(true);
    const res = await updateProfile({ user: name, avatar: null });
    setRemovingPhoto(false);
    if (res.success) {
      setAvatar(null);
      if (fileRef.current) fileRef.current.value = ''; // allow re-picking the same file
      toast.success('Photo removed');
    } else {
      toast.error(res.error || 'Failed to remove photo');
    }
  };

  const handleSaveProfile = async () => {
    setSavingProfile(true);
    const res = await updateProfile({ user: name, avatar });
    setSavingProfile(false);
    if (res.success) toast.success('Profile updated');
    else toast.error(res.error || 'Failed to update profile');
  };

  // --- Security (change own password) ---
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [savingPw, setSavingPw] = useState(false);
  // Which boxes are currently revealed. Per field, not one switch for all
  // three: the reason to reveal the new password (checking what you typed) is
  // not a reason to put your current one on the screen as well.
  const [shown, setShown] = useState({ current: false, next: false, confirm: false });
  // Shown under the form rather than only as a toast, so the reason a refused
  // change was refused stays on screen while it is being corrected.
  const [pwError, setPwError] = useState(null);

  /*
   * MIN_PASSWORD_LENGTH in backend/utils/password.js. Checked here only to save
   * a round trip on an obvious mistake — the server validates independently and
   * is the authority. If the two ever disagree the server wins, and its message
   * is what gets shown.
   */
  const MIN_PASSWORD_LENGTH = 5;

  const passwordProblem = () => {
    if (!pw.current || !pw.next || !pw.confirm) return 'Please fill in all three password fields.';
    if (pw.next.length < MIN_PASSWORD_LENGTH) {
      return `Your new password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    }
    if (pw.next !== pw.confirm) return 'The new passwords do not match.';
    // Caught here because the server accepts it and the change would then be a
    // no-op the person believes worked.
    if (pw.next === pw.current) return 'Your new password must be different from your current one.';
    return null;
  };

  const handleUpdatePassword = async (e) => {
    e?.preventDefault?.();
    const problem = passwordProblem();
    if (problem) {
      setPwError(problem);
      toast.error(problem);
      return;
    }
    setPwError(null);
    setSavingPw(true);
    const res = await changePassword(pw.current, pw.next);
    setSavingPw(false);
    if (res.success) {
      toast.success('Password updated. Your other sessions have been signed out.');
      setPw({ current: '', next: '', confirm: '' });
      setShown({ current: false, next: false, confirm: false });
    } else {
      // The server's own wording — "Current password is incorrect", the
      // strength rule, or the rate limiter's refusal — rather than a generic
      // line that hides which of them it was.
      const message = res.error || 'Could not update your password. Please try again.';
      setPwError(message);
      toast.error(message);
    }
  };

  const initial = (name || user?.email || 'U').charAt(0);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex justify-between items-center">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="text-xl font-bold text-slate-800 tracking-tight">Account Settings</h2>
            <ModuleInfoButton />
          </div>
          <p className="text-sm text-slate-500 mt-1">
            Manage your personal profile and security.
          </p>
        </div>
      </div>

      <div className="flex flex-col md:flex-row gap-8">
        {/* Sidebar Tabs — hidden when there is only one section (profile only),
            since a single-item tab strip is just visual noise. */}
        {tabs.length > 1 && (
        <div className="w-full md:w-64 flex flex-col gap-1 p-2 bg-slate-50/80 rounded-2xl border border-slate-200/60 shadow-inner h-fit">
          {tabs.map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`relative flex items-center gap-3 px-4 py-3.5 rounded-xl text-sm font-bold transition-all z-10 overflow-hidden ${
                activeTab === tab.id
                ? 'text-white shadow-md shadow-[#1a5b9e]/20'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
              }`}
            >
              {activeTab === tab.id && (
                <motion.div
                  layoutId="activeTab_settings"
                  className="absolute inset-0 bg-linear-to-r from-[#1a5b9e] to-[#15467a] z-[-1]"
                  transition={{ type: "spring", bounce: 0.2, duration: 0.6 }}
                />
              )}
              <tab.icon size={18} className={activeTab === tab.id ? 'text-white/90' : 'text-slate-400'} />
              {tab.label}
            </button>
          ))}
        </div>
        )}

        {/* Content Area */}
        <div className="flex-1">
          {activeTab === 'profile' && (
            <div className="flex flex-col gap-6">
              <Card>
                <CardContent className="p-6">
                  <h3 className="text-lg font-bold text-slate-800 mb-6">Profile Information</h3>

                  <div className="flex flex-col md:flex-row gap-8 items-start">
                    <div className="flex flex-col items-center gap-4">
                      <div className="w-32 h-32 rounded-full bg-slate-200 border-4 border-white shadow-md flex items-center justify-center text-4xl font-black text-slate-500 uppercase overflow-hidden">
                        {avatar ? (
                          <img src={avatar} alt="Profile" className="w-full h-full object-cover" />
                        ) : (
                          initial
                        )}
                      </div>
                      <input ref={fileRef} type="file" accept="image/*" onChange={handlePhotoPick} className="hidden" />
                      <div className="flex flex-col items-center gap-2">
                        <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
                          {avatar ? 'Change Photo' : 'Upload Photo'}
                        </Button>
                        {avatar && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={handleRemovePhoto}
                            disabled={removingPhoto}
                            className="text-error-600 border-error-200 hover:bg-error-50"
                          >
                            <Trash2 size={14} className="mr-1.5" />
                            {removingPhoto ? 'Removing...' : 'Remove Photo'}
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex-1 w-full flex flex-col gap-6">
                      {/* Full Name is the only editable field, so it leads on its
                          own row; the read-only details sit paired below it. */}
                      <div className="flex flex-col gap-1.5">
                        <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Full Name</label>
                        <div className="relative">
                          <User className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your full name" className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 font-medium text-slate-800" />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Email Address</label>
                          <div className="relative">
                            <Mail className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                            <input type="email" defaultValue={user?.email} disabled className="w-full pl-10 pr-4 py-2 border border-slate-200 bg-slate-50 rounded-lg outline-none font-medium text-slate-500 cursor-not-allowed" />
                          </div>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Company</label>
                          <div className="relative">
                            <Building className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                            <input type="text" defaultValue={user?.company || '—'} disabled className="w-full pl-10 pr-4 py-2 border border-slate-200 bg-slate-50 rounded-lg outline-none font-medium text-slate-500 cursor-not-allowed" />
                          </div>
                        </div>
                      </div>

                      <p className="text-xs text-slate-400">
                        Email and company are managed by your administrator and can't be edited here.
                      </p>
                    </div>
                  </div>

                  <div className="mt-8 flex justify-end">
                    <Button variant="primary" onClick={handleSaveProfile} disabled={savingProfile}>
                      {savingProfile ? 'Saving...' : 'Save Changes'}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </div>
          )}

          {activeTab === 'security' && (
            <Card>
              <CardContent className="p-6">
                <h3 className="text-lg font-bold text-slate-800 mb-1">Change Password</h3>
                <p className="text-sm text-slate-500 mb-6">
                  Update the password you use to sign in. You stay signed in here; any other
                  device signed in to this account is signed out.
                </p>

                <form onSubmit={handleUpdatePassword} className="flex flex-col gap-6 max-w-md">
                  {/* `username` is hidden and read-only purely so password
                      managers can file the change against the right account —
                      without it they offer to save the new password under no
                      identity, or under the last one they saw. */}
                  <input
                    type="text"
                    name="username"
                    autoComplete="username"
                    value={user?.email || ''}
                    readOnly
                    hidden
                  />

                  {PASSWORD_FIELDS.map(({ key, label, autoComplete }) => (
                    <div key={key} className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`pw-${key}`}
                        className="text-xs font-bold text-slate-500 uppercase tracking-wider"
                      >
                        {label}
                      </label>
                      <div className="relative">
                        <Key className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={16} />
                        <input
                          id={`pw-${key}`}
                          name={key}
                          type={shown[key] ? 'text' : 'password'}
                          autoComplete={autoComplete}
                          value={pw[key]}
                          onChange={(e) => { setPw({ ...pw, [key]: e.target.value }); setPwError(null); }}
                          placeholder="••••••••"
                          className="w-full pl-10 pr-11 py-2 border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 font-medium text-slate-800"
                        />
                        <button
                          type="button"
                          onClick={() => setShown((v) => ({ ...v, [key]: !v[key] }))}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
                          aria-label={shown[key] ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
                          aria-pressed={shown[key]}
                          title={shown[key] ? 'Hide' : 'Show'}
                          tabIndex={-1}
                        >
                          {shown[key] ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      </div>
                    </div>
                  ))}

                  <p className="text-xs text-slate-400 -mt-2">
                    At least {MIN_PASSWORD_LENGTH} characters, and different from your current password.
                  </p>

                  {pwError && (
                    <p role="alert" className="text-sm font-semibold text-error-600 bg-error-50 border border-error-200 rounded-lg px-3 py-2">
                      {pwError}
                    </p>
                  )}

                  <div className="mt-2">
                    <Button type="submit" variant="primary" disabled={savingPw}>
                      {savingPw ? 'Updating...' : 'Update Password'}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

        </div>
      </div>
    </div>
  );
};
