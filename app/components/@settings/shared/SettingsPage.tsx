import type { ReactNode } from 'react';

// One page header for every Control Panel tab, rendered by ControlPanel so tabs don't each invent their own.
export function SettingsPageHeader({ title, description }: { title: string; description?: string }) {
  return (
    <header className="mb-6">
      <h1 className="text-2xl font-semibold text-bolt-elements-textPrimary">{title}</h1>
      {description && <p className="mt-1 text-sm text-bolt-elements-textSecondary">{description}</p>}
    </header>
  );
}

// The single back-link style used by sub-views inside a tab (Setup Guide, connector detail, plugin detail).
export function BackButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex appearance-none items-center gap-1.5 rounded-md border-0 bg-transparent px-0 py-1 text-sm font-medium text-bolt-elements-textSecondary transition-colors hover:text-bolt-elements-textPrimary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bolt-elements-borderColorActive"
    >
      <span className="i-ph:arrow-left h-4 w-4" />
      {children}
    </button>
  );
}
