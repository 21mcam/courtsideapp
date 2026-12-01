// /account — the signed-in person's own login: name/phone, password,
// and (members) where their credits came from and went.
//
// Members AND staff use it (staff just don't get phone or credit
// history — those live on the member record). Bookings and the
// subscription stay on the member Home; this page doesn't repeat them.
// Email change is intentionally absent until there's a verify-the-new-
// address flow; the copy points people to the facility instead.

import { useCallback, useEffect, useState } from 'react';

import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { memberCreditLabel } from '../format.js';
import { Button, Card, Field, Input, Page, PageHeader } from '../components/ui/index.js';

export default function AccountPage() {
  const { me } = useAuth();
  const isMember = Boolean(me.memberships.member);
  return (
    <Page width="narrow">
      <PageHeader title="Account" description={`Your login for ${me.tenant.name}.`} />
      <ProfileCard />
      {isMember && <FamilyCard />}
      {isMember && <EmailUpdatesCard />}
      <PasswordCard />
      {isMember && <CreditsCard />}
    </Page>
  );
}

// Marketing email opt-in/out (migration 038). Hidden when the
// facility doesn't collect sign-ups — unless this person is already on
// the list, in which case they can still leave it.
function EmailUpdatesCard() {
  const [state, setState] = useState(null); // { marketing, marketing_opt_in }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/api/me/marketing')
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => b && setState(b))
      .catch(() => {});
  }, []);

  if (!state) return null;
  const { marketing, marketing_opt_in: config } = state;
  if (!config.enabled && !marketing.opted_in) return null;

  async function toggle(next) {
    setBusy(true);
    setError('');
    try {
      const res = await api('/api/me/marketing', {
        method: 'PUT',
        body: JSON.stringify({ opted_in: next }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Could not save.');
      setState(body);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Email updates">
      <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-slate-700">
        <input
          type="checkbox"
          className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
          checked={marketing.opted_in}
          disabled={busy || (!config.enabled && !marketing.opted_in)}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span>
          {config.label}
          <span className="block text-xs text-slate-500">
            {marketing.opted_in
              ? 'You’re on the list. Untick to unsubscribe.'
              : 'Optional. Booking emails are sent either way.'}
          </span>
        </span>
      </label>
      {error && <p className="mt-2 text-sm text-rose-600">{error}</p>}
    </Card>
  );
}

// Family (migration 034, docs/design/FAMILY_ACCOUNTS.md): the kids
// this member books for. Booking on their behalf arrives in the next
// release; this card is where they're added first.
function FamilyCard() {
  const [list, setList] = useState(null);
  const [max, setMax] = useState(10);
  const [editing, setEditing] = useState(null); // dependent id | 'new' | null
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api('/api/me/dependents');
      const body = await res.json();
      if (!res.ok) throw new Error();
      setList(body.dependents);
      setMax(body.max);
    } catch {
      setError('Could not load your family.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function remove(d) {
    setError('');
    const res = await api(`/api/me/dependents/${d.id}`, { method: 'DELETE' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(
        body.code === 'has_upcoming_bookings'
          ? `${d.first_name} has upcoming bookings — cancel those first.`
          : body.error || 'Could not remove.',
      );
      return;
    }
    load();
  }

  return (
    <Card
      title="Family"
      actions={
        list && list.length < max && editing !== 'new' && (
          <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
            Add a family member
          </Button>
        )
      }
    >
      <p className="mb-3 text-sm text-slate-500">
        Kids or family members you book for. They share your plan and credits — no
        separate account needed.
      </p>
      {error && <p className="mb-2 text-sm text-rose-600">{error}</p>}
      {list?.length === 0 && editing !== 'new' && (
        <p className="text-sm text-slate-500">Nobody added yet.</p>
      )}
      {list?.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {list.map((d) =>
            editing === d.id ? (
              <li key={d.id} className="py-3">
                <DependentForm
                  initial={d}
                  onCancel={() => setEditing(null)}
                  onSaved={() => {
                    setEditing(null);
                    load();
                  }}
                />
              </li>
            ) : (
              <li key={d.id} className="flex items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="text-sm font-medium text-slate-900">
                    {d.first_name} {d.last_name}
                  </p>
                  {d.birth_year && (
                    <p className="text-xs text-slate-500">Born {d.birth_year}</p>
                  )}
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(d.id)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => remove(d)}>
                    Remove
                  </Button>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
      {editing === 'new' && (
        <div className="mt-3 border-t border-slate-100 pt-3">
          <DependentForm
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null);
              load();
            }}
          />
        </div>
      )}
    </Card>
  );
}

function DependentForm({ initial = null, onCancel, onSaved }) {
  const { me } = useAuth();
  const [form, setForm] = useState({
    first_name: initial?.first_name ?? '',
    // New kids usually share the family name.
    last_name: initial?.last_name ?? me.user.last_name ?? '',
    birth_year: initial?.birth_year ? String(initial.birth_year) : '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const body = {
      first_name: form.first_name,
      last_name: form.last_name,
      birth_year: form.birth_year.trim() ? Number(form.birth_year) : null,
    };
    try {
      const res = await api(initial ? `/api/me/dependents/${initial.id}` : '/api/me/dependents', {
        method: initial ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(errorText(out, 'Could not save.'));
        return;
      }
      onSaved();
    } catch {
      setError('Could not reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="First name">
          <Input required autoFocus value={form.first_name} onChange={set('first_name')} />
        </Field>
        <Field label="Last name">
          <Input required value={form.last_name} onChange={set('last_name')} />
        </Field>
        <Field label="Birth year" hint="Optional">
          <Input
            inputMode="numeric"
            pattern="[0-9]{4}"
            maxLength={4}
            value={form.birth_year}
            onChange={set('birth_year')}
          />
        </Field>
      </div>
      {error && <p className="text-sm text-rose-600">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function errorText(body, fallback) {
  const fields = body?.details?.fieldErrors;
  const first = fields && Object.values(fields)[0]?.[0];
  return first || body?.error || fallback;
}

function ProfileCard() {
  const { me, refresh } = useAuth();
  const isMember = Boolean(me.memberships.member);
  const [form, setForm] = useState({
    first_name: me.user.first_name ?? '',
    last_name: me.user.last_name ?? '',
    phone: me.memberships.member?.phone ?? '',
  });
  const [status, setStatus] = useState(null); // { ok, text }
  const [busy, setBusy] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      const body = { first_name: form.first_name, last_name: form.last_name };
      if (isMember) body.phone = form.phone;
      const res = await api('/api/me/profile', { method: 'PATCH', body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatus({ ok: false, text: errorText(out, 'Could not save.') });
        return;
      }
      await refresh();
      setStatus({ ok: true, text: 'Saved.' });
    } catch {
      setStatus({ ok: false, text: 'Could not reach the server.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Profile">
      <form onSubmit={save} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name">
            <Input required value={form.first_name} onChange={set('first_name')} autoComplete="given-name" />
          </Field>
          <Field label="Last name">
            <Input required value={form.last_name} onChange={set('last_name')} autoComplete="family-name" />
          </Field>
        </div>
        {isMember && (
          <Field label="Mobile phone">
            <Input type="tel" value={form.phone} onChange={set('phone')} autoComplete="tel" />
          </Field>
        )}
        <Field
          label="Email"
          hint={`This is your sign-in. To change it, ask ${me.tenant.name}.`}
        >
          <Input value={me.user.email} disabled />
        </Field>
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
          {status && (
            <span className={`text-sm ${status.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
              {status.text}
            </span>
          )}
        </div>
      </form>
    </Card>
  );
}

function PasswordCard() {
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function save(e) {
    e.preventDefault();
    setStatus(null);
    if (form.next.length < 8) {
      setStatus({ ok: false, text: 'New password must be at least 8 characters.' });
      return;
    }
    if (form.next !== form.confirm) {
      setStatus({ ok: false, text: "New passwords don't match." });
      return;
    }
    setBusy(true);
    try {
      const res = await api('/api/me/password', {
        method: 'POST',
        body: JSON.stringify({ current_password: form.current, new_password: form.next }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        const text =
          out.error === 'current password is incorrect'
            ? 'Your current password is not right.'
            : out.error === 'new password must be different'
              ? 'Pick a password you are not already using.'
              : errorText(out, 'Could not change your password.');
        setStatus({ ok: false, text });
        return;
      }
      setForm({ current: '', next: '', confirm: '' });
      setStatus({ ok: true, text: 'Password changed.' });
    } catch {
      setStatus({ ok: false, text: 'Could not reach the server.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Password">
      <form onSubmit={save} className="space-y-4">
        <Field label="Current password">
          <Input type="password" required value={form.current} onChange={set('current')} autoComplete="current-password" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="New password" hint="At least 8 characters.">
            <Input type="password" required value={form.next} onChange={set('next')} autoComplete="new-password" />
          </Field>
          <Field label="Confirm new password">
            <Input type="password" required value={form.confirm} onChange={set('confirm')} autoComplete="new-password" />
          </Field>
        </div>
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={busy}>
            {busy ? 'Changing…' : 'Change password'}
          </Button>
          {status && (
            <span className={`text-sm ${status.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
              {status.text}
            </span>
          )}
        </div>
      </form>
    </Card>
  );
}

function CreditsCard() {
  const { me } = useAuth();
  const tz = me.tenant.timezone;
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (offset) => {
    setLoading(true);
    try {
      const res = await api(`/api/me/credits?offset=${offset}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      setEntries((prev) => (offset === 0 ? body.entries : [...prev, ...body.entries]));
      setTotal(body.total);
    } catch {
      setError('Could not load your credit history.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(0);
  }, [load]);

  return (
    <Card
      title="Credit history"
      actions={
        me.credits && (
          <span className="text-sm text-slate-500">
            Balance <strong className="text-slate-900">{me.credits.current_credits}</strong>
          </span>
        )
      }
    >
      {error && <p className="text-sm text-rose-600">{error}</p>}
      {total === 0 && <p className="text-sm text-slate-500">No credit activity yet.</p>}
      {entries.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {entries.map((e) => (
            <li key={e.id} className="flex items-start justify-between gap-4 py-2.5">
              <div className="min-w-0">
                <p className="text-sm text-slate-900">{memberCreditLabel(e, tz)}</p>
                <p className="text-xs text-slate-500">
                  {new Date(e.created_at).toLocaleDateString('en-US', {
                    timeZone: tz,
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  })}{' '}
                  · balance {e.balance_after}
                </p>
              </div>
              <span
                className={`shrink-0 text-sm font-semibold tabular-nums ${
                  e.amount > 0 ? 'text-emerald-700' : 'text-slate-700'
                }`}
              >
                {e.amount > 0 ? `+${e.amount}` : e.amount}
              </span>
            </li>
          ))}
        </ul>
      )}
      {total != null && entries.length < total && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-3"
          disabled={loading}
          onClick={() => load(entries.length)}
        >
          {loading ? 'Loading…' : 'Show more'}
        </Button>
      )}
    </Card>
  );
}
