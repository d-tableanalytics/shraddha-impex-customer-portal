import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { Eye, Loader2, RotateCcw, Save, Send, Lock, History as HistoryIcon } from "lucide-react";

import { Drawer } from "../../../../components/ui/Drawer";
import { Button } from "../../../../components/ui/Button";
import { Badge } from "../../../../components/ui/Badge";
import { ConfirmationDialog } from "../../../../components/ui/ConfirmationDialog";
import { emailSettingsApi, errorMessage } from "../../../../services/emailSettings";
import { formatWhen, parseList } from "./emailUi";

/**
 * One email's template, recipients, preview, test send and history.
 *
 * The subject and body are TEMPLATES laid over what the system builds:
 * `{{defaultSubject}}` is the subject the portal would send, and `{{content}}`
 * is the body it builds — tables, totals and links included. Those two alone
 * are the default, so an admin adds text around them (or replaces them)
 * rather than rebuilding a booking table by hand.
 *
 * Read-only without the Edit cell: everything shows, nothing saves.
 */

const DEFAULT_SUBJECT = "{{defaultSubject}}";
const DEFAULT_BODY = "{{content}}";

const PLACEHOLDER_HELP = {
  content: "Everything the system builds for this email (tables, totals, links)",
  defaultSubject: "The subject the system would use",
};

export const EmailTemplateEditor = ({ emailKey, canEdit, onClose, onSaved }) => {
  const [tpl, setTpl] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const lastField = useRef("bodyHtml");
  const subjectRef = useRef(null);
  const bodyRef = useRef(null);

  const toForm = (t) => ({
    subject: t.subject ?? DEFAULT_SUBJECT,
    bodyHtml: t.bodyHtml ?? DEFAULT_BODY,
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

  // Live preview, a moment after typing stops.
  useEffect(() => {
    if (!form || !emailKey) return undefined;
    const timer = setTimeout(() => {
      emailSettingsApi.preview(emailKey, { subject: form.subject, bodyHtml: form.bodyHtml })
        .then((p) => { setPreview(p); setPreviewError(null); })
        .catch((err) => setPreviewError(errorMessage(err, "Preview failed.")));
    }, 500);
    return () => clearTimeout(timer);
  }, [emailKey, form?.subject, form?.bodyHtml]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (field) => (e) => {
    const value = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [field]: value }));
  };

  /** Put a placeholder where the cursor was, in whichever field was last used. */
  const insert = (name) => {
    if (!canEdit) return;
    const field = lastField.current;
    const el = field === "subject" ? subjectRef.current : bodyRef.current;
    const token = `{{${name}}}`;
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
        subject: form.subject,
        bodyHtml: form.bodyHtml,
        recipients: { includeCompanyCc: form.includeCompanyCc, extraCc: parseList(form.extraCc) },
        expectedVersion: tpl.version,
      });
      setTpl(saved);
      setForm(toForm(saved));
      toast.success("Email template saved.");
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
      toast.success("Reset to the default wording and recipients.");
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
      const out = await emailSettingsApi.sendTest(emailKey, { subject: form.subject, bodyHtml: form.bodyHtml });
      toast.success(`Test email sent to ${out.to}.`);
      loadHistory();
    } catch (err) {
      toast.error(errorMessage(err, "The test email could not be sent."));
    } finally {
      setBusy(null);
    }
  };

  const dirty = tpl && form && (
    form.subject !== (tpl.subject ?? DEFAULT_SUBJECT)
    || form.bodyHtml !== (tpl.bodyHtml ?? DEFAULT_BODY)
    || form.includeCompanyCc !== tpl.includeCompanyCc
    || parseList(form.extraCc).join(",") !== (tpl.extraCc || []).join(",")
  );

  const placeholders = tpl ? ["content", "defaultSubject", ...tpl.placeholders] : [];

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
            {tpl.locked && (
              <Badge variant="warning"><Lock size={11} className="mr-1" />Mandatory — always sent</Badge>
            )}
            {tpl.customized && <Badge variant="primary">Customised</Badge>}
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
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="email-body" className="text-xs font-semibold text-slate-700">Body (HTML)</label>
                <textarea
                  id="email-body"
                  ref={bodyRef}
                  value={form.bodyHtml}
                  onChange={set("bodyHtml")}
                  onFocus={() => { lastField.current = "bodyHtml"; }}
                  disabled={!canEdit}
                  rows={12}
                  spellCheck={false}
                  className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg shadow-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50"
                />
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  <code>{"{{content}}"}</code> is everything the portal builds for this email. Keep it to send the
                  full details, and add your own text before or after it. Scripts, forms and event handlers are
                  removed when you save.
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-slate-700">Placeholders</span>
                <div className="flex flex-wrap gap-1.5">
                  {placeholders.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => insert(p)}
                      disabled={!canEdit}
                      title={PLACEHOLDER_HELP[p] || `Insert {{${p}}}`}
                      className="px-2 py-0.5 rounded-md border border-slate-200 bg-slate-50 text-[11px] font-mono text-slate-700 hover:bg-primary-50 hover:border-primary-200 disabled:opacity-60 disabled:hover:bg-slate-50"
                    >
                      {`{{${p}}}`}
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
                  <iframe title="Email preview" sandbox="" srcDoc={preview.html} className="w-full h-[440px] bg-white" />
                </div>
              ) : (
                <div className="flex justify-center p-8"><Loader2 className="animate-spin text-slate-300" size={22} /></div>
              )}
            </div>
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-4">
              <Button variant="outline" size="sm" onClick={() => setConfirmReset(true)} disabled={Boolean(busy) || !tpl.customized}>
                <RotateCcw size={14} className="mr-1.5" /> Reset to default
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
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
              <HistoryIcon size={14} /> Change history
            </div>
            {history.length === 0 ? (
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
        title="Reset this email?"
        description="The subject, body and recipients go back to the portal's defaults. Whether the email is on or off does not change."
        confirmText="Reset"
        variant="danger"
      />
    </Drawer>
  );
};

export default EmailTemplateEditor;
