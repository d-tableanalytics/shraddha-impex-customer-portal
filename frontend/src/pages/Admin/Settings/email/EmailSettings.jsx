import { useCallback, useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import { Loader2, Lock, Pencil, Eye, Server, ShieldAlert } from "lucide-react";

import { PageHeader } from "../../../../components/common/PageHeader";
import { Card, CardContent } from "../../../../components/ui/Card";
import { Button } from "../../../../components/ui/Button";
import { Badge } from "../../../../components/ui/Badge";
import { useUserStore } from "../../../../store/userStore";
import { canAction } from "../../../../utils/permissions";
import { emailSettingsApi, errorMessage } from "../../../../services/emailSettings";
import { EmailTemplateEditor } from "./EmailTemplateEditor";
import { formatWhen, joinList, parseList } from "./emailUi";

/**
 * Admin → Email Settings (route /admin/email-settings,
 * cell administration.email_settings).
 *
 * View shows everything; Edit is needed to change anything. The server
 * enforces the same two cells, so hiding a control here is only a courtesy.
 * Nothing stored = every email goes out exactly as it did before this screen.
 */

const TABS = [
  { key: "notifications", label: "Notifications" },
  { key: "general", label: "General" },
  { key: "reports", label: "Reports" },
  { key: "history", label: "History" },
];

const inputCls =
  "w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50 disabled:text-slate-500";

/** No switch exists in components/ui, so a small accessible one lives here. */
export const Switch = ({ checked, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60 ${
      checked ? "bg-primary-600" : "bg-slate-300"
    }`}
  >
    <span
      className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : "translate-x-0.5"}`}
    />
  </button>
);

const Section = ({ title, subtitle, children }) => (
  <Card>
    <CardContent className="p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-sm font-bold text-slate-900">{title}</h3>
        {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </CardContent>
  </Card>
);

const Field = ({ id, label, hint, children }) => (
  <div className="flex flex-col gap-1.5">
    <label htmlFor={id} className="text-xs font-semibold text-slate-700">{label}</label>
    {children}
    {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
  </div>
);

// ── Notifications ─────────────────────────────────────────────────────────

const NotificationsTab = ({ data, canEdit, onToggle, onOpen, busyKey }) => {
  const masterOff = data.settings.masterEnabled === false;
  return (
    <div className="flex flex-col gap-5">
      {masterOff && (
        <div className="flex items-start gap-2 px-4 py-3 rounded-lg bg-warning-50 border border-warning-200 text-xs text-warning-700">
          <ShieldAlert size={16} className="shrink-0 mt-0.5" />
          All portal emails are switched off in the General tab. Only the mandatory sign-in code is still sent.
        </div>
      )}
      {data.groups.map((group) => {
        const emails = data.emails.filter((e) => e.group === group);
        if (!emails.length) return null;
        return (
          <Section key={group} title={group}>
            <ul className="flex flex-col divide-y divide-slate-100">
              {emails.map((e) => {
                const fixed = e.locked || e.controlledBy === "reports";
                return (
                  <li key={e.key} className="flex flex-col sm:flex-row sm:items-center gap-3 py-3" data-testid={`email-row-${e.key}`}>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-800">{e.label}</span>
                        {e.locked && <Badge variant="warning"><Lock size={11} className="mr-1" />Mandatory</Badge>}
                        {e.controlledBy === "reports" && <Badge>On/off in Reports tab</Badge>}
                        {e.customized && <Badge variant="primary">Customised</Badge>}
                        {!e.includeCompanyCc && <Badge>No company Cc</Badge>}
                        {e.extraCc.length > 0 && <Badge>+{e.extraCc.length} Cc</Badge>}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">{e.trigger}</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">To: {e.recipients}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <Button variant="ghost" size="sm" onClick={() => onOpen(e.key)} aria-label={`${canEdit ? "Edit" : "View"} ${e.label}`}>
                        {canEdit ? <Pencil size={14} className="mr-1.5" /> : <Eye size={14} className="mr-1.5" />}
                        {canEdit ? "Edit" : "View"}
                      </Button>
                      {busyKey === e.key ? (
                        <Loader2 size={18} className="animate-spin text-slate-400" />
                      ) : (
                        <Switch
                          checked={e.enabled}
                          disabled={!canEdit || fixed}
                          onChange={(v) => onToggle(e, v)}
                          label={`${e.label} email ${e.enabled ? "on" : "off"}`}
                        />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </Section>
        );
      })}
    </div>
  );
};

// ── General ───────────────────────────────────────────────────────────────

const LIST_FIELDS = [
  { key: "companyCc", label: "Company Cc", hint: "Copied on customer emails that copy the company." },
  { key: "alwaysCc", label: "Always Cc", hint: "Copied on every email that copies the company." },
  { key: "supportTeam", label: "Support team", hint: "Receives the support copies of bookings and indents." },
];

const settingsToForm = (s) => ({
  masterEnabled: s.masterEnabled !== false,
  senderName: s.senderName ?? "",
  lists: Object.fromEntries(LIST_FIELDS.map((f) => [f.key, { useDefault: s[f.key] === null, text: joinList(s[f.key]) }])),
  blocked: joinList(s.blocked),
  headerTitle: s.shell.headerTitle ?? "",
  footerText: s.shell.footerText ?? "",
  brandColor: s.shell.brandColor ?? "",
});

const GeneralTab = ({ data, canEdit, onSaved }) => {
  const [form, setForm] = useState(() => settingsToForm(data.settings));
  const [saving, setSaving] = useState(false);
  useEffect(() => { setForm(settingsToForm(data.settings)); }, [data.settings]);

  const d = data.defaults;
  const setList = (key, patch) => setForm((f) => ({ ...f, lists: { ...f.lists, [key]: { ...f.lists[key], ...patch } } }));

  const save = async () => {
    setSaving(true);
    try {
      const body = {
        expectedVersion: data.settings.version,
        masterEnabled: form.masterEnabled,
        senderName: form.senderName.trim() || null,
        blocked: parseList(form.blocked),
        shell: {
          headerTitle: form.headerTitle.trim() || null,
          footerText: form.footerText.trim() || null,
          brandColor: form.brandColor.trim() || null,
        },
      };
      for (const f of LIST_FIELDS) {
        const l = form.lists[f.key];
        body[f.key] = l.useDefault ? null : parseList(l.text);
      }
      await emailSettingsApi.saveSettings(body);
      toast.success("Email settings saved.");
      onSaved();
    } catch (err) {
      toast.error(errorMessage(err, "Could not save the email settings."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <Section title="Sending" subtitle="Switching emails off stops every portal email except the mandatory sign-in code.">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-slate-800">Send portal emails</div>
            <p className="text-xs text-slate-500">Master switch for all Customer Portal emails.</p>
          </div>
          <Switch
            checked={form.masterEnabled}
            disabled={!canEdit}
            onChange={(v) => setForm((f) => ({ ...f, masterEnabled: v }))}
            label="Send portal emails"
          />
        </div>
        <Field id="sender-name" label="Sender name" hint={`Shown as the "From" name. Blank uses "${d.senderName || "the server default"}". The address itself comes from the server.`}>
          <input id="sender-name" className={inputCls} value={form.senderName} maxLength={80} disabled={!canEdit}
            placeholder={d.senderName || ""} onChange={(e) => setForm((f) => ({ ...f, senderName: e.target.value }))} />
        </Field>
      </Section>

      <Section title="Recipients" subtitle="Comma-separated addresses. Tick “Use default” to follow the server configuration.">
        {LIST_FIELDS.map((f) => {
          const l = form.lists[f.key];
          return (
            <div key={f.key} className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor={`list-${f.key}`} className="text-xs font-semibold text-slate-700">{f.label}</label>
                <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
                  <input type="checkbox" checked={l.useDefault} disabled={!canEdit}
                    onChange={(e) => setList(f.key, { useDefault: e.target.checked, text: e.target.checked ? l.text : (l.text || joinList(d[f.key])) })}
                    className="rounded border-slate-300 text-primary-600 focus:ring-primary-500" />
                  Use default
                </label>
              </div>
              <input id={`list-${f.key}`} className={inputCls} disabled={!canEdit || l.useDefault}
                value={l.useDefault ? joinList(d[f.key]) : l.text}
                onChange={(e) => setList(f.key, { text: e.target.value })} />
              <p className="text-[11px] text-slate-500">{f.hint}</p>
            </div>
          );
        })}
        <Field id="blocked" label="Also never email" hint="Mail to these addresses is dropped. The server's own blocked list always applies as well.">
          <input id="blocked" className={inputCls} disabled={!canEdit} value={form.blocked}
            onChange={(e) => setForm((f) => ({ ...f, blocked: e.target.value }))} />
          {d.blockedFloor.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
              <Lock size={11} /> Always blocked: {d.blockedFloor.join(", ")}
            </div>
          )}
        </Field>
      </Section>

      <Section title="Email layout" subtitle="The header and footer around every email. Blank keeps the default.">
        <Field id="header-title" label="Header title">
          <input id="header-title" className={inputCls} maxLength={120} disabled={!canEdit} placeholder={d.shell.headerTitle}
            value={form.headerTitle} onChange={(e) => setForm((f) => ({ ...f, headerTitle: e.target.value }))} />
        </Field>
        <Field id="footer-text" label="Footer text">
          <textarea id="footer-text" rows={2} className={inputCls} maxLength={500} disabled={!canEdit} placeholder={d.shell.footerText}
            value={form.footerText} onChange={(e) => setForm((f) => ({ ...f, footerText: e.target.value }))} />
        </Field>
        <Field id="brand-color" label="Brand colour" hint={`Hex colour, e.g. ${d.shell.brandColor}.`}>
          <div className="flex items-center gap-2">
            <span className="h-8 w-8 rounded-md border border-slate-200" style={{ background: form.brandColor || d.shell.brandColor }} />
            <input id="brand-color" className={`${inputCls} max-w-[160px]`} disabled={!canEdit} placeholder={d.shell.brandColor}
              value={form.brandColor} onChange={(e) => setForm((f) => ({ ...f, brandColor: e.target.value }))} />
          </div>
        </Field>
      </Section>

      <Section title="Mail server" subtitle={data.smtp.note}>
        <div className="flex items-start gap-3 text-xs">
          <Server size={16} className="text-slate-400 mt-0.5" />
          <div className="flex flex-col gap-1">
            <div>Status: {data.smtp.configured ? <Badge variant="success">Configured</Badge> : <Badge variant="danger">Not configured</Badge>}</div>
            {data.smtp.configured && <div className="text-slate-600">Host: {data.smtp.host}:{data.smtp.port}</div>}
            {data.smtp.fromAddress && <div className="text-slate-600">From address: {data.smtp.fromAddress}</div>}
          </div>
        </div>
      </Section>

      {canEdit && (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setForm(settingsToForm(data.settings))} disabled={saving}>Discard</Button>
          <Button onClick={save} loading={saving}>Save settings</Button>
        </div>
      )}
    </div>
  );
};

// ── Reports ───────────────────────────────────────────────────────────────

const REPORTS = [
  { key: "inventory", label: "Weekly inventory report" },
  { key: "history", label: "Weekly order history report" },
];

const reportToForm = (stored) => ({
  enabled: stored.enabled === null ? "default" : stored.enabled ? "on" : "off",
  cron: stored.cron ?? "",
  timezone: stored.timezone ?? "",
  to: stored.to ?? "",
  cc: stored.cc === null ? "" : joinList(stored.cc),
  alertTo: stored.alertTo ?? "",
  format: stored.format ?? "",
});

const formToReport = (f) => ({
  enabled: f.enabled === "default" ? null : f.enabled === "on",
  cron: f.cron.trim() || null,
  timezone: f.timezone.trim() || null,
  to: f.to.trim() || null,
  cc: f.cc.trim() ? parseList(f.cc) : null,
  alertTo: f.alertTo.trim() || null,
  format: f.format || null,
});

const ReportsTab = ({ data, canEdit, onSaved }) => {
  const initial = useCallback(() => Object.fromEntries(REPORTS.map((r) => [r.key, reportToForm(data.reports[r.key].stored)])), [data.reports]);
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setForm(initial()); }, [initial]);

  const set = (report, field) => (e) => setForm((f) => ({ ...f, [report]: { ...f[report], [field]: e.target.value } }));

  const save = async () => {
    setSaving(true);
    try {
      await emailSettingsApi.saveReports(Object.fromEntries(REPORTS.map((r) => [r.key, formToReport(form[r.key])])));
      toast.success("Report schedules saved. They take effect immediately.");
      onSaved();
    } catch (err) {
      toast.error(errorMessage(err, "Could not save the report settings."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {REPORTS.map((r) => {
        const eff = data.reports[r.key].effective;
        const f = form[r.key];
        const id = (field) => `${r.key}-${field}`;
        return (
          <Section key={r.key} title={r.label} subtitle="Blank fields use the server configuration, shown as the placeholder.">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-slate-500">Currently:</span>
              {eff.enabled ? <Badge variant="success">On</Badge> : <Badge>Off</Badge>}
              {eff.enabled && eff.cron && <span className="font-mono text-slate-600">{eff.cron} ({eff.timezone})</span>}
              {eff.problems?.length > 0 && <Badge variant="danger">{eff.problems.join(" ")}</Badge>}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field id={id("enabled")} label="Send this report">
                <select id={id("enabled")} className={inputCls} disabled={!canEdit} value={f.enabled} onChange={set(r.key, "enabled")}>
                  <option value="default">Server default</option>
                  <option value="on">On</option>
                  <option value="off">Off</option>
                </select>
              </Field>
              <Field id={id("format")} label="Attachment format">
                <select id={id("format")} className={inputCls} disabled={!canEdit} value={f.format} onChange={set(r.key, "format")}>
                  <option value="">Server default ({eff.format})</option>
                  <option value="xlsx">Excel</option>
                  <option value="pdf">PDF</option>
                  <option value="both">Excel and PDF</option>
                </select>
              </Field>
              <Field id={id("cron")} label="Schedule (cron)" hint='Five fields, e.g. "0 8 * * 1" = Mondays 08:00.'>
                <input id={id("cron")} className={`${inputCls} font-mono`} disabled={!canEdit} placeholder={eff.cron || ""} value={f.cron} onChange={set(r.key, "cron")} />
              </Field>
              <Field id={id("timezone")} label="Time zone">
                <input id={id("timezone")} className={inputCls} disabled={!canEdit} placeholder={eff.timezone || ""} value={f.timezone} onChange={set(r.key, "timezone")} />
              </Field>
              <Field id={id("to")} label="To">
                <input id={id("to")} className={inputCls} disabled={!canEdit} placeholder={eff.to || ""} value={f.to} onChange={set(r.key, "to")} />
              </Field>
              <Field id={id("cc")} label="Cc (comma separated)">
                <input id={id("cc")} className={inputCls} disabled={!canEdit} placeholder={joinList(eff.cc)} value={f.cc} onChange={set(r.key, "cc")} />
              </Field>
              <Field id={id("alertTo")} label="Failure alert to">
                <input id={id("alertTo")} className={inputCls} disabled={!canEdit} placeholder={eff.alertTo || ""} value={f.alertTo} onChange={set(r.key, "alertTo")} />
              </Field>
            </div>
          </Section>
        );
      })}
      {canEdit && (
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setForm(initial())} disabled={saving}>Discard</Button>
          <Button onClick={save} loading={saving}>Save reports</Button>
        </div>
      )}
    </div>
  );
};

// ── History ───────────────────────────────────────────────────────────────

const ACTION_BADGE = { enable: "success", disable: "warning", reset: "neutral", test: "primary", update: "primary" };

const HistoryTab = ({ emails }) => {
  const [key, setKey] = useState("");
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(null);

  useEffect(() => {
    setRows(null);
    emailSettingsApi.history({ key: key || undefined, limit: 100 })
      .then(setRows)
      .catch((err) => { toast.error(errorMessage(err, "Could not load the history.")); setRows([]); });
  }, [key]);

  return (
    <Section title="Change history" subtitle="Every change to the email settings, newest first.">
      <div className="max-w-xs">
        <select aria-label="Filter by email" className={inputCls} value={key} onChange={(e) => setKey(e.target.value)}>
          <option value="">All changes</option>
          {emails.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}
        </select>
      </div>
      {rows === null ? (
        <div className="flex justify-center p-6"><Loader2 className="animate-spin text-slate-400" size={22} /></div>
      ) : rows.length === 0 ? (
        <p className="text-xs text-slate-400">No changes recorded yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500 border-b border-slate-200">
                <th className="py-2 pr-3 font-semibold">When</th>
                <th className="py-2 pr-3 font-semibold">By</th>
                <th className="py-2 pr-3 font-semibold">Action</th>
                <th className="py-2 pr-3 font-semibold">What changed</th>
                <th className="py-2 font-semibold" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 align-top">
                  <td className="py-2 pr-3 whitespace-nowrap text-slate-500 tabular-nums">{formatWhen(r.at)}</td>
                  <td className="py-2 pr-3 font-semibold text-slate-700">{r.actorName}</td>
                  <td className="py-2 pr-3"><Badge variant={ACTION_BADGE[r.action] || "neutral"}>{r.action}</Badge></td>
                  <td className="py-2 pr-3 text-slate-700">
                    {r.summary}
                    {open === r.id && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 mt-2">
                        <pre className="p-2 rounded bg-slate-50 border border-slate-200 whitespace-pre-wrap break-all text-[11px]">Before: {JSON.stringify(r.before, null, 2)}</pre>
                        <pre className="p-2 rounded bg-slate-50 border border-slate-200 whitespace-pre-wrap break-all text-[11px]">After: {JSON.stringify(r.after, null, 2)}</pre>
                      </div>
                    )}
                  </td>
                  <td className="py-2 text-right">
                    {(r.before || r.after) && (
                      <button type="button" className="text-primary-600 hover:underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                        {open === r.id ? "Hide" : "Details"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
};

// ── Page ──────────────────────────────────────────────────────────────────

export const EmailSettings = () => {
  const { user } = useUserStore();
  const canEdit = canAction(user, "administration", "email_settings", "edit") === true;
  const [tab, setTab] = useState("notifications");
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [busyKey, setBusyKey] = useState(null);

  const load = useCallback(() =>
    emailSettingsApi.overview()
      .then((d) => { setData(d); setLoadError(null); })
      .catch((err) => setLoadError(errorMessage(err, "Could not load the email settings."))), []);

  useEffect(() => { load(); }, [load]);

  const toggle = async (email, enabled) => {
    setBusyKey(email.key);
    try {
      await emailSettingsApi.saveTemplate(email.key, { enabled, expectedVersion: email.version });
      toast.success(`"${email.label}" email switched ${enabled ? "on" : "off"}.`);
      await load();
    } catch (err) {
      toast.error(errorMessage(err, "Could not change this email."));
    } finally {
      setBusyKey(null);
    }
  };

  const counts = useMemo(() => {
    if (!data) return null;
    const on = data.emails.filter((e) => e.enabled).length;
    return { on, total: data.emails.length };
  }, [data]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Email Settings"
        subtitle="Turn portal emails on or off, edit their wording and recipients, and schedule the weekly reports."
        actions={counts && <Badge variant="primary">{counts.on} of {counts.total} emails on</Badge>}
      />

      {loadError ? (
        <div className="px-4 py-3 rounded-lg bg-error-50 border border-error-200 text-sm text-error-700">{loadError}</div>
      ) : !data ? (
        <div className="flex justify-center p-12"><Loader2 className="animate-spin text-slate-400" size={28} /></div>
      ) : (
        <>
          <div role="tablist" className="flex gap-1 border-b border-slate-200 overflow-x-auto">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px whitespace-nowrap ${
                  tab === t.key ? "border-primary-600 text-primary-700" : "border-transparent text-slate-500 hover:text-slate-700"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {!canEdit && (
            <div className="text-xs text-slate-500">You can view these settings. Changing them needs the Edit permission on Email Settings.</div>
          )}

          {tab === "notifications" && (
            <NotificationsTab data={data} canEdit={canEdit} onToggle={toggle} onOpen={setEditing} busyKey={busyKey} />
          )}
          {tab === "general" && <GeneralTab data={data} canEdit={canEdit} onSaved={load} />}
          {tab === "reports" && <ReportsTab data={data} canEdit={canEdit} onSaved={load} />}
          {tab === "history" && <HistoryTab emails={data.emails} />}

          {data.settings.updatedAt && (
            <p className="text-[11px] text-slate-400">Settings last changed {formatWhen(data.settings.updatedAt)}.</p>
          )}
        </>
      )}

      <EmailTemplateEditor
        emailKey={editing}
        canEdit={canEdit}
        onClose={() => setEditing(null)}
        onSaved={() => load()}
      />
    </div>
  );
};

export default EmailSettings;
