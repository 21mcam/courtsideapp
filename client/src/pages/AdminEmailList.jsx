// /admin/email-list — the facility's marketing email list (migration
// 038). Explicit opt-ins only: people who ticked the "email me deals"
// box at checkout or signup, or told staff yes. Nobody lands here just
// for booking.
//
// List + search, CSV download (columns match Mailchimp's import), add
// someone who said yes in person, remove someone who asked, and the
// checkbox on/off + wording. Provider sync is designed but not live,
// so the page says "download and import" for now.

import { useCallback, useEffect, useState } from 'react';
import { Download } from 'lucide-react';

import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { formatDate } from '../format.js';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Field,
  Input,
  Page,
  PageHeader,
} from '../components/ui/index.js';

const SOURCE_LABELS = {
  booking: 'Online booking',
  class_booking: 'Class booking',
  signup: 'Account signup',
  account: 'Account settings',
  admin: 'Staff',
  import: 'Import',
};

const WITHDRAWAL_LABELS = {
  unsubscribe_link: 'Email link',
  account: 'Account settings',
  admin: 'Staff',
  provider: 'Mailchimp',
};

const FILTERS = [
  { key: 'opted_in', label: 'Subscribed' },
  { key: 'withdrawn', label: 'Unsubscribed' },
];

function fullName(c) {
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || '—';
}

export default function AdminEmailList() {
  const { tenant } = useAuth();
  const tz = tenant.timezone;
  const [status, setStatus] = useState('opted_in');
  const [query, setQuery] = useState('');
  const [data, setData] = useState(null); // { consents, total, counts }
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [adding, setAdding] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    const params = new URLSearchParams({ status });
    if (query.trim()) params.set('q', query.trim());
    try {
      const res = await api(`/api/admin/marketing/consents?${params}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setData(body);
    } catch (err) {
      setError(err.message);
    }
  }, [status, query]);

  useEffect(() => {
    const t = setTimeout(load, query ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  async function download() {
    setDownloading(true);
    setError(null);
    try {
      const res = await api('/api/admin/marketing/consents.csv?status=opted_in');
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const match = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = match?.[1] ?? 'email-list.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  async function remove(c) {
    setRemoving(null);
    const res = await api(`/api/admin/marketing/consents/${c.id}/withdraw`, { method: 'POST' });
    if (!res.ok) {
      setError('Could not remove — try again.');
      return;
    }
    setNotice(`${c.email} is off the list.`);
    load();
  }

  const counts = data?.counts;

  return (
    <Page width="default">
      <PageHeader
        title="Email list"
        description="Customers who said yes to deals & news emails. Only people who ticked the box (or told your staff yes) are here."
        actions={
          <>
            <Button variant="secondary" onClick={() => setAdding(true)}>
              Add someone
            </Button>
            <Button onClick={download} disabled={downloading}>
              <Download size={16} /> {downloading ? 'Preparing…' : 'Download CSV'}
            </Button>
          </>
        }
      />

      {notice && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {notice}
        </div>
      )}

      {adding && (
        <AddSubscriber
          onCancel={() => setAdding(false)}
          onAdded={(c) => {
            setAdding(false);
            setNotice(`${c.email} added.`);
            load();
          }}
        />
      )}

      <Card padded={false}>
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-5 py-3">
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setStatus(f.key)}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${
                  status === f.key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'
                }`}
              >
                {f.label}
                {counts && (
                  <span className="ml-1.5 text-xs text-slate-400">{counts[f.key]}</span>
                )}
              </button>
            ))}
          </div>
          <Input
            className="max-w-xs"
            type="search"
            placeholder="Search name or email"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {error && (
          <div className="border-b border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {error}
          </div>
        )}
        {data === null ? (
          <p className="px-5 py-4 text-sm text-slate-400">loading…</p>
        ) : data.consents.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-slate-500">
            {query
              ? 'Nobody matches that search.'
              : status === 'opted_in'
                ? 'No one yet. The “email me deals” box is on your booking page and signup form.'
                : 'No one has unsubscribed.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-5 py-2">Name</th>
                  <th className="px-5 py-2">Email</th>
                  <th className="px-5 py-2">{status === 'opted_in' ? 'Joined' : 'Left'}</th>
                  <th className="px-5 py-2">How</th>
                  <th className="px-5 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.consents.map((c) => (
                  <tr key={c.id}>
                    <td className="px-5 py-2.5 text-slate-900">{fullName(c)}</td>
                    <td className="px-5 py-2.5 text-slate-700">{c.email}</td>
                    <td className="px-5 py-2.5 text-slate-500">
                      {formatDate(c.opted_in ? c.opted_in_at : c.withdrawn_at, tz)}
                    </td>
                    <td className="px-5 py-2.5">
                      {c.opted_in ? (
                        <Badge tone="success" className="whitespace-nowrap">
                          {SOURCE_LABELS[c.opt_in_source] ?? c.opt_in_source}
                        </Badge>
                      ) : (
                        <Badge className="whitespace-nowrap">
                          {WITHDRAWAL_LABELS[c.withdrawal_source] ?? 'Unsubscribed'}
                        </Badge>
                      )}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      {c.opted_in && (
                        <button
                          type="button"
                          className="text-sm text-slate-500 hover:text-rose-600"
                          onClick={() => setRemoving(c)}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.total > data.consents.length && (
              <p className="px-5 py-3 text-xs text-slate-500">
                Showing {data.consents.length} of {data.total}. Search to narrow it down, or
                download the CSV for everyone.
              </p>
            )}
          </div>
        )}
      </Card>

      <CheckboxSettings />

      <Card title="Mailchimp">
        <p className="text-sm text-slate-600">
          Automatic sync is coming. For now, download the CSV and import it into your Mailchimp
          audience — the columns already match. It only ever contains people who said yes.
        </p>
      </Card>

      {removing && (
        <ConfirmDialog
          title="Remove from email list?"
          message={`${removing.email} won’t be included in future email-list exports. Do this when someone asks to stop getting emails.`}
          confirmLabel="Remove"
          onConfirm={() => remove(removing)}
          onClose={() => setRemoving(null)}
        />
      )}
    </Page>
  );
}

function AddSubscriber({ onCancel, onAdded }) {
  const [form, setForm] = useState({ first_name: '', last_name: '', email: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api('/api/admin/marketing/consents', {
        method: 'POST',
        body: JSON.stringify({
          email: form.email.trim(),
          ...(form.first_name.trim() ? { first_name: form.first_name.trim() } : {}),
          ...(form.last_name.trim() ? { last_name: form.last_name.trim() } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error === 'invalid input' ? 'Check the email address.' : body.error);
      onAdded(body.consent);
    } catch (err) {
      setError(err.message || 'Could not add.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Add someone who said yes">
      <form onSubmit={save} className="space-y-4">
        <p className="text-sm text-slate-500">
          Only add people who told you they want deals &amp; news emails. It’s recorded as
          staff-entered, with your name.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="First name">
            <Input
              value={form.first_name}
              onChange={(e) => setForm({ ...form, first_name: e.target.value })}
            />
          </Field>
          <Field label="Last name">
            <Input
              value={form.last_name}
              onChange={(e) => setForm({ ...form, last_name: e.target.value })}
            />
          </Field>
          <Field label="Email">
            <Input
              required
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
          </Field>
        </div>
        {error && <p className="text-sm text-rose-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Adding…' : 'Add to list'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function CheckboxSettings() {
  const [settings, setSettings] = useState(null);
  const [label, setLabel] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    api('/api/admin/marketing/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => {
        if (!b) return;
        setSettings(b.marketing_settings);
        setLabel(b.marketing_settings.opt_in_label ?? '');
        setEnabled(b.marketing_settings.opt_in_enabled);
      })
      .catch(() => {});
  }, []);

  if (!settings) return null;

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const res = await api('/api/admin/marketing/settings', {
        method: 'PUT',
        body: JSON.stringify({ opt_in_enabled: enabled, opt_in_label: label.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Could not save.');
      setSettings(body.marketing_settings);
      setLabel(body.marketing_settings.opt_in_label ?? '');
      setMessage({ ok: true, text: 'Saved.' });
    } catch (err) {
      setMessage({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const preview = label.trim() || settings.default_opt_in_label;

  return (
    <Card title="Sign-up checkbox">
      <form onSubmit={save} className="space-y-4">
        <label className="flex items-center gap-3 text-sm text-slate-700">
          <input
            type="checkbox"
            className="h-5 w-5 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Show the checkbox on the booking page and signup form
        </label>
        <Field
          label="Wording"
          hint="Unchecked by default and always optional. Each sign-up saves the wording they saw."
        >
          <Input
            maxLength={200}
            placeholder={settings.default_opt_in_label}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </Field>
        <div className="rounded-lg border border-dashed border-slate-300 p-3">
          <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-400">
            Preview
          </p>
          <label className="flex items-start gap-3 text-sm text-slate-700">
            <input type="checkbox" disabled className="mt-0.5 h-5 w-5 rounded border-slate-300" />
            <span>
              {preview}
              <span className="block text-xs text-slate-500">Optional. Unsubscribe anytime.</span>
            </span>
          </label>
        </div>
        <div className="flex items-center justify-end gap-3">
          {message && (
            <span className={`text-sm ${message.ok ? 'text-emerald-600' : 'text-rose-600'}`}>
              {message.text}
            </span>
          )}
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </Card>
  );
}
