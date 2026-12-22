import { useEffect, useState } from 'react';
import { RULES_LIMITS, utf8Bytes } from '~/lib/common/project-context';
import { t } from '~/lib/i18n';

type Settings = { rules: string; publicStarters: boolean };

export function RulesPage() {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [rules, setRules] = useState('');
  const [publicStarters, setPublicStarters] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const apply = (s: Settings) => {
    setSaved(s);
    setRules(s.rules);
    setPublicStarters(s.publicStarters);
  };

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch('/api/admin/rules');
        const body = (await res.json().catch(() => ({}))) as Settings & { error?: string };

        if (res.ok) {
          apply(body);
        } else {
          setFailure(t('admin.error', { error: body.error ?? res.statusText }));
        }
      } catch (e) {
        setFailure(t('admin.error', { error: String(e) }));
      }
    })();
  }, []);

  const bytes = utf8Bytes(rules);
  const tooLarge = bytes > RULES_LIMITS.ORG_BYTES;
  const dirty = !!saved && (rules !== saved.rules || publicStarters !== saved.publicStarters);

  async function save() {
    setMessage(null);
    setFailure(null);
    setSaving(true);

    const next = { rules, publicStarters };

    try {
      const res = await fetch('/api/admin/rules', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });

      if (res.ok) {
        setSaved(next);
        setMessage(t('admin.rules.saved'));
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setFailure(t('admin.error', { error: body.error ?? res.statusText }));
      }
    } catch (e) {
      setFailure(t('admin.error', { error: String(e) }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('admin.rules.title')}</h1>
      <p className="text-sm">{t('admin.rules.help')}</p>
      <textarea
        className="w-full rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 p-2 font-mono text-sm"
        rows={20}
        value={rules}
        onChange={(e) => setRules(e.target.value)}
      />
      <p className="text-sm">{t('admin.rules.bytes', { n: bytes, max: RULES_LIMITS.ORG_BYTES })}</p>
      {tooLarge && (
        <p role="alert" className="text-sm">
          {t('admin.rules.tooLarge', { max: `${RULES_LIMITS.ORG_BYTES / 1024} KB` })}
        </p>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={publicStarters} onChange={(e) => setPublicStarters(e.target.checked)} />
        {t('admin.rules.publicStarters')}
      </label>
      {failure && (
        <p role="alert" className="text-sm">
          {failure}
        </p>
      )}
      {message && <p className="text-sm">{message}</p>}
      <div>
        <button
          type="button"
          className="rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-3 py-1 disabled:opacity-50"
          disabled={!dirty || tooLarge || saving}
          onClick={() => void save()}
        >
          {t('admin.rules.save')}
        </button>
      </div>
    </div>
  );
}
