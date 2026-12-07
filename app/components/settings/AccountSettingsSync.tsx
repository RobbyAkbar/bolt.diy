import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { Button } from '~/components/ui/Button';
import { Dialog, DialogDescription, DialogTitle } from '~/components/ui/Dialog';
import {
  migrationPrompt,
  migrationResultMessage,
  pendingMigration,
  saveBrowserSettings,
  skipBrowserSettings,
  type BrowserSettings,
} from '~/lib/persistence/migrateSettingsToServer';
import { fetchUserSettings } from '~/lib/persistence/serverSettings';
import { initUserSettings, keysEnabled } from '~/lib/stores/userSettings';

type Offer = { userId: string; found: BrowserSettings };

/** Loads the account settings and, once per user, asks before moving browser keys/settings to the account. */
export function AccountSettingsSync() {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      const account = await initUserSettings();

      if (!account) {
        return;
      }

      // A failed fetch means we cannot tell what the account holds, so do nothing this load.
      const found = await fetchUserSettings()
        .then((server) => pendingMigration(account.userId, keysEnabled.get(), server.settings !== null))
        .catch(() => null);

      if (found) {
        setOffer({ userId: account.userId, found });
      }
    })();
  }, []);

  if (!offer) {
    return null;
  }

  const save = async () => {
    setSaving(true);

    try {
      // Re-fetch so keys/settings the account gained meanwhile still win.
      const server = await fetchUserSettings();
      const result = await saveBrowserSettings(offer.userId, offer.found, server);

      if (result.ok) {
        const message = migrationResultMessage(result);

        if (result.saved || result.uploadedSettings) {
          toast.success(message);
        } else {
          toast.info(message);
        }
      } else {
        toast.error("Some settings could not be saved. We'll ask again next time.");
      }
    } catch {
      toast.error("Some settings could not be saved. We'll ask again next time.");
    }

    setSaving(false);
    setOffer(null);
  };

  const skip = () => {
    skipBrowserSettings(offer.userId);
    setOffer(null);
  };

  // Escape / overlay dismiss does nothing: the question is asked again next load.
  return (
    <RadixDialog.Root open>
      <Dialog showCloseButton={false}>
        <div className="p-6">
          <DialogTitle>Move browser settings to your account?</DialogTitle>
          <DialogDescription className="mb-4">{migrationPrompt(offer.found)}</DialogDescription>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={skip} disabled={saving}>
              Skip
            </Button>
            <Button
              variant="default"
              onClick={save}
              disabled={saving}
              className="bg-bolt-elements-item-backgroundAccent text-bolt-elements-item-contentAccent hover:bg-bolt-elements-button-primary-backgroundHover"
            >
              Save
            </Button>
          </div>
        </div>
      </Dialog>
    </RadixDialog.Root>
  );
}
