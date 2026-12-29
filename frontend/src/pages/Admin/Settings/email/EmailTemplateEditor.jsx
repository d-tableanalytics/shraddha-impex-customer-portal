import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  Eye, Loader2, RotateCcw, Save, Send, Lock, History as HistoryIcon, ChevronDown, ChevronUp, Info, AlertTriangle, Undo2,
} from "lucide-react";

import { Drawer } from "../../../../components/ui/Drawer";
import { Button } from "../../../../components/ui/Button";
import { Badge } from "../../../../components/ui/Badge";
import { ConfirmationDialog } from "../../../../components/ui/ConfirmationDialog";
import { emailSettingsApi, errorMessage } from "../../../../services/emailSettings";
import { formatWhen, parseList, toFriendly, fromFriendly } from "./emailUi";

/**
 * One email: its subject, message, recipients, preview, test send and history.
 *
 * The message is PLAIN TEXT, written the way the customer will read it. Words
 * in [square brackets] are filled in when the email is sent ([Customer name],
 * [Booking ID] …), and [Details] is the reference box and tables the portal
 * builds from the booking itself. Nothing here is HTML.
 *
 * The editor opens on the email's standard wording. An email nobody changed
 * keeps going out exactly as the portal builds it; only a saved change
 * replaces it.
 *
 * Read-only without the Edit cell: everything shows, nothing saves.
 */

const inputClass =
  "w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none "
  + "focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50 disabled:text-slate-600";

export const EmailTemplateEditor = ({ emailKey, canEdit, onClose, onSaved }) => {
  const [tpl, setTpl] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [history, setHistory] = useState([]);
  const [showHistory, setShowHistory] = useState(false);
  const [busy, setBusy] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const lastField = useRef("message");
  const subjectRef = useRef(null);
  const messageRef = useRef(null);

  const labels = tpl?.labels || {};
  const detailsToken = `[${labels.details || "Details"}]`;

  /** The message the editor opens with: the saved one, or the standard wording. */
  const startingMessage = (t) => toFriendly(t.bodyText ?? t.defaults?.bodyText ?? "", t.labels || {});
  const toForm = (t) => ({
    subject: t.subject ? toFriendly(t.subject, t.labels || {}) : "",
    message: startingMessage(t),
    includeCompanyCc: t.includeCompanyCc,
    extraCc: (t.extraCc || []).join(", "),
  });

  const loadHistory = () =>
    emailSettingsApi.history({ key: emailKey, limit: 20 }).then(setHistory).catch(() => setHistory([]));

  useEffect(() => {
    if (!emailKey) return undefined;
    let cancelled = false;
    setTpl(null);
    setForm(null);
    setPreview(null);
    emailSettingsApi.getTemplate(emailKey)
      .then((t) => {
        if (cancelled) return;
        setTpl(t);
        setForm(toForm(t));
      })
      .catch((err) => toast.error(errorMessage(err, "Could not load this email.")));
    loadHistory();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emailKey]);

  const messageChanged = Boolean(tpl && form && form.message !== startingMessage(tpl));

  /** What preview, test and save send: only what the admin actually changed. */
  const draft = () => ({
    subject: form.subject.trim() ? fromFriendly(form.subject.trim(), labels) : null,
    ...(messageChanged ? { bodyText: fromFriendly(form.message, labels) } : {}),
  });

  // Live preview, a moment after typing stops.
  useEffect(() => {
    if (!form || !emailKey || !tpl) return undefined;
    const timer = setTimeout(() => {
      emailSettingsApi.preview(emailKey, draft())
        .then((p) => { setPreview(p); setPreviewError(null); })
        .catch((err) => setPreviewError(errorMessage(err, "Preview failed.")));
    }, 500);
    return () => clearTimeout(timer);
  }, [emailKey, tpl, form?.subject, form?.message]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (field) => (e) => {
    const value = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [field]: value }));
  };

  /** Put a field where the cursor was. [Details] only ever goes in the message. */
  const insert = (name) => {
    if (!canEdit) return;
    const field = name === "details" ? "message" : lastField.current;
    const el = field === "subject" ? subjectRef.current : messageRef.current;
    const token = `[${labels[name] || name}]`;
    setForm((f) => {
      const value = f[field] ?? "";
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      return { ...f, [field]: value.slice(0, start) + token + value.slice(end) };
    });
    requestAnimationFrame(() => el?.focus());
  };

  const save = async () => {
    setBusy("save");
    try {
      const saved = await emailSettingsApi.saveTemplate(emailKey, {
        ...draft(),
        recipients: { includeCompanyCc: form.includeCompanyCc, extraCc: parseList(form.extraCc) },
        expectedVersion: tpl.version,
      });
      setTpl(saved);
      setForm(toForm(saved));
      toast.success("Email saved.");
      loadHistory();
      onSaved?.(saved);
    } catch (err) {
      toast.error(errorMessage(err, "Could not save this email."));
    } finally {
      setBusy(null);
    }
  };

  const reset = async () => {
    setBusy("reset");
    try {
      const saved = await emailSettingsApi.resetTemplate(emailKey);
      setTpl(saved);
      setForm(toForm(saved));
      setConfirmReset(false);
      toast.success("Back to the standard email.");
      loadHistory();
      onSaved?.(saved);
    } catch (err) {
      toast.error(errorMessage(err, "Could not reset this email."));
    } finally {
      setBusy(null);
    }
  };

  const sendTest = async () => {
    setBusy("test");
    try {
      const out = await emailSettingsApi.sendTest(emailKey, draft());
      toast.success(`Test email sent to ${out.to}.`);
      loadHistory();
    } catch (err) {
      toast.error(errorMessage(err, "The test email could not be sent."));
    } finally {
      setBusy(null);
    }
  };

  const dirty = tpl && form && (
    form.subject.trim() !== (tpl.subject ? toFriendly(tpl.subject, labels) : "")
    || messageChanged
    || form.includeCompanyCc !== tpl.includeCompanyCc
    || parseList(form.extraCc).join(",") !== (tpl.extraCc || []).join(",")
  );

  const usingOldHtml = Boolean(tpl?.bodyHtml && !tpl?.bodyText);
  const status = !tpl ? null
    : tpl.bodyText ? { variant: "primary", text: "Using your edited message" }
      : usingOldHtml ? { variant: "warning", text: "Using an older custom HTML body" }
        : { variant: "success", text: "Using the standard email" };
  const missingDetails = form && !form.message.toLowerCase().includes(detailsToken.toLowerCase());
  const fields = tpl ? ["details", ...tpl.placeholders] : [];

  return (
    <Drawer isOpen={Boolean(emailKey)} onClose={onClose} title={tpl ? tpl.label : "Email"} maxWidth="max-w-6xl">
      {!form ? (
        <div className="flex justify-center p-12">
          <Loader2 className="animate-spin text-slate-400" size={28} />
        </div>
      ) : (
        <div className="flex flex-col gap-5" data-testid="email-template-editor">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span>{tpl.trigger}</span>
            {status && <Badge variant={status.variant}>{status.text}</Badge>}
            {tpl.locked && (
              <Badge variant="warning"><Lock size={11} className="mr-1" />Mandatory — always sent</Badge>
            )}
            {!canEdit && <Badge>View only</Badge>}
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            {/* ── Editor ───────────────────────────────────────────── */}
            <div className="flex flex-col gap-4 min-w-0">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="email-subject" className="text-xs font-semibold text-slate-700">Subject</label>
                <input
                  id="email-subject"
                  ref={subjectRef}
                  value={form.subject}
                  onChange={set("subject")}
                  onFocus={() => { lastField.current = "subject"; }}
                  disabled={!canEdit}
                  maxLength={300}
                  placeholder={`Standard subject, e.g. "${tpl.sample?.subject || ""}"`}
                  className={inputClass}
                />
                <p className="text-[11px] text-slate-500">Leave empty to keep the standard subject.</p>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="email-message" className="text-xs font-semibold text-slate-700">Message</label>
                  {canEdit && messageChanged && (
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, message: startingMessage(tpl) }))}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-primary-600 hover:text-primary-700"
                    >
                      <Undo2 size={12} /> Undo my changes
                    </button>
                  )}
                </div>
                <textarea
                  id="email-message"
                  ref={messageRef}
                  value={form.message}
                  onChange={set("message")}
                  onFocus={() => { lastField.current = "message"; }}
                  disabled={!canEdit}
                  rows={14}
                  className={`${inputClass} leading-relaxed`}
                />
                {usingOldHtml && (
                  <div className="flex gap-2 px-3 py-2 rounded-lg bg-warning-50 border border-warning-200 text-[11px] text-warning-700">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      This email still uses a custom HTML body saved earlier. It stays in use until you save a
                      message here, or reset the email.
                    </span>
                  </div>
                )}
                {missingDetails && (
                  <div className="flex gap-2 px-3 py-2 rounded-lg bg-warning-50 border border-warning-200 text-[11px] text-warning-700">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      The message has no {detailsToken}, so the email will not show the booking details and tables.
                    </span>
                  </div>
                )}
                <div className="flex gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 leading-relaxed">
                  <Info size={14} className="shrink-0 mt-0.5 text-slate-400" />
                  <span>
                    Write the email the way the reader should see it. Leave an empty line between paragraphs.
                    Words in <strong>[square brackets]</strong> are filled in automatically when the email is sent.{" "}
                    <strong>{detailsToken}</strong> is where the booking details and tables appear.
                    Put two stars around words to make them bold, like <code>**confirmed**</code>.
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-slate-700">Add a field</span>
                <div className="flex flex-wrap gap-1.5">
                  {fields.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => insert(p)}
                      disabled={!canEdit}
                      title={p === "details"
                        ? "The booking details and tables the portal fills in"
                        : `Insert [${labels[p] || p}] where the cursor is`}
                      className={`px-2 py-0.5 rounded-md border text-[11px] disabled:opacity-60 ${p === "details"
                        ? "border-primary-200 bg-primary-50 text-primary-700 font-semibold hover:bg-primary-100"
                        : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-primary-50 hover:border-primary-200"}`}
                    >
                      + {labels[p] || p}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-2 rounded-lg border border-slate-200 p-3">
                <span className="text-xs font-semibold text-slate-700">Recipients</span>
                <p className="text-[11px] text-slate-500">{tpl.recipients}</p>
                <label className="flex items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={form.includeCompanyCc}
                    onChange={set("includeCompanyCc")}
                    disabled={!canEdit}
                    className="rounded border-slate-300 text-primary-600 focus:ring-primary-500"
                  />
                  Copy the company Cc addresses (General tab) on this email
                </label>
                <div className="flex flex-col gap-1">
                  <label htmlFor="email-extra-cc" className="text-[11px] font-semibold text-slate-600">Also copy (comma separated)</label>
                  <input
                    id="email-extra-cc"
                    value={form.extraCc}
                    onChange={set("extraCc")}
                    disabled={!canEdit}
                    placeholder="name@shraddhaimpex.net"
                    className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50"
                  />
                </div>
              </div>
            </div>

            {/* ── Preview ──────────────────────────────────────────── */}
            <div className="flex flex-col gap-2 min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Eye size={14} /> Preview <span className="font-normal text-slate-400">(sample data)</span>
              </div>
              {previewError ? (
                <div className="px-3 py-2 rounded-lg bg-error-50 border border-error-200 text-xs text-error-700">{previewError}</div>
              ) : preview ? (
                <div className="rounded-lg border border-slate-200 overflow-hidden">
                  <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-xs">
                    <div className="text-slate-500">From: <span className="text-slate-700">{preview.from}</span></div>
                    <div className="text-slate-500">Subject: <span className="font-semibold text-slate-800" data-testid="preview-subject">{preview.subject}</span></div>
                  </div>
                  {/* sandbox with no permissions: the preview can run nothing. */}
                  <iframe title="Email preview" sandbox="" srcDoc={preview.html} className="w-full h-[520px] bg-white" />
                </div>
              ) : (
                <div className="flex justify-center p-8"><Loader2 className="animate-spin text-slate-300" size={22} /></div>
              )}
            </div>
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-4">
              <Button variant="outline" size="sm" onClick={() => setConfirmReset(true)} disabled={Boolean(busy) || !tpl.customized}>
                <RotateCcw size={14} className="mr-1.5" /> Reset to standard email
              </Button>
              <Button variant="outline" size="sm" onClick={sendTest} loading={busy === "test"} disabled={Boolean(busy)}>
                {busy !== "test" && <Send size={14} className="mr-1.5" />} Send test to me
              </Button>
              <Button size="sm" onClick={save} loading={busy === "save"} disabled={Boolean(busy) || !dirty}>
                {busy !== "save" && <Save size={14} className="mr-1.5" />} Save
              </Button>
            </div>
          )}

          <div className="flex flex-col gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setShowHistory((v) => !v)}
              aria-expanded={showHistory}
              className="self-start flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-primary-700"
              data-testid="toggle-history"
            >
              <HistoryIcon size={14} />
              {showHistory ? "Hide change history" : "Show change history"}
              <span className="font-normal text-slate-400">({history.length})</span>
              {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
            {!showHistory ? null : history.length === 0 ? (
              <p className="text-xs text-slate-400">No changes recorded for this email yet.</p>
            ) : (
              <ul className="flex flex-col divide-y divide-slate-100 text-xs">
                {history.map((h) => (
                  <li key={h.id} className="py-1.5 flex flex-wrap gap-x-3">
                    <span className="text-slate-400 tabular-nums">{formatWhen(h.at)}</span>
                    <span className="font-semibold text-slate-700">{h.actorName}</span>
                    <span className="text-slate-600">{h.summary}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <ConfirmationDialog
        isOpen={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={reset}
        loading={busy === "reset"}
        title="Go back to the standard email?"
        description="The subject, message and recipients go back to the portal's standard ones. Whether the email is on or off does not change."
        confirmText="Reset"
        variant="danger"
      />
    </Drawer>
  );
};

export default EmailTemplateEditor;
