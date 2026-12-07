// Optional marketing email opt-in (migration 038). Unchecked by
// default, never required, never blocks a booking or signup. The
// wording comes from the server (tenant-editable) — the server records
// its own copy of that wording as the consent text, so never send the
// label back.
//
// `config` is { enabled, label } from the API; renders nothing when the
// facility has the checkbox switched off.

export default function MarketingOptIn({ config, checked, onChange, className = '' }) {
  if (!config?.enabled) return null;
  return (
    <label
      className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-lg py-1 text-sm text-slate-700 ${className}`}
    >
      <input
        type="checkbox"
        data-testid="marketing-opt-in"
        className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        {config.label}
        <span className="block text-xs text-slate-500">Optional. Unsubscribe anytime.</span>
      </span>
    </label>
  );
}
