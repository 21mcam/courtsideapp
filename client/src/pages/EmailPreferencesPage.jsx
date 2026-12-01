// /email-preferences?token=… — the no-login unsubscribe page linked
// from booking emails sent to people on the facility's email list
// (migration 038). Possession of the link is the auth.
//
// Loading the page changes nothing (email security scanners prefetch
// links); the button does the POST.

import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CircleCheck } from 'lucide-react';

import { api } from '../api.js';
import { Button, Card } from '../components/ui/index.js';
import PublicHeader from './walkin/PublicHeader.jsx';

export default function EmailPreferencesPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const [data, setData] = useState(null); // { email, opted_in, tenant_name }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const path = `/api/customers/marketing/unsubscribe/${encodeURIComponent(token)}`;

  useEffect(() => {
    if (!token) {
      setError('This link is incomplete. Use the link from your email.');
      return;
    }
    api(path)
      .then(async (res) => {
        if (!res.ok) throw new Error(res.status === 404 ? 'not_found' : 'error');
        setData(await res.json());
      })
      .catch((err) =>
        setError(
          err.message === 'not_found'
            ? "We couldn't find that link. It may have been copied incompletely."
            : 'Something went wrong. Please try again.',
        ),
      );
  }, [path, token]);

  async function unsubscribe() {
    setBusy(true);
    setError(null);
    try {
      const res = await api(path, { method: 'POST' });
      if (!res.ok) throw new Error();
      setData(await res.json());
    } catch {
      setError('Could not unsubscribe. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <PublicHeader />
      <main className="mx-auto max-w-md space-y-4 p-4 sm:p-6">
        <Card title="Email preferences">
          {error && <p className="text-sm text-rose-600">{error}</p>}
          {!data && !error && <p className="text-sm text-slate-400">loading…</p>}
          {data && data.opted_in && (
            <div className="space-y-4">
              <p className="text-sm text-slate-700">
                <span className="font-medium">{data.email}</span> is on {data.tenant_name}
                ’s email list for deals and news.
              </p>
              <Button className="h-12 w-full text-base" disabled={busy} onClick={unsubscribe}>
                {busy ? 'Unsubscribing…' : 'Unsubscribe'}
              </Button>
              <p className="text-xs text-slate-500">
                Booking confirmations and reminders still arrive — they aren’t marketing.
              </p>
            </div>
          )}
          {data && !data.opted_in && (
            <div className="flex items-start gap-3">
              <CircleCheck className="mt-0.5 shrink-0 text-emerald-600" size={20} />
              <div className="space-y-1 text-sm text-slate-700">
                <p>
                  <span className="font-medium">{data.email}</span> won’t get deals or news
                  emails from {data.tenant_name}.
                </p>
                <p className="text-xs text-slate-500">
                  Changed your mind? Tick the email box next time you book.
                </p>
              </div>
            </div>
          )}
        </Card>
      </main>
    </div>
  );
}
