import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { isPlainObject, readJson } from '~/lib/.server/history/http';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { withSettings } from '~/lib/.server/settings/http';
import { getSettings, listSecrets, parseSettings, putSettings } from '~/lib/.server/settings/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const loader = (args: LoaderFunctionArgs) =>
  withSettings(args, ['GET'], async ({ db, userId }) => {
    const mk = await loadMasterKey(args.context as UsageContext);

    return Response.json({
      settings: await getSettings(db, userId),
      keysEnabled: mk !== null,
      secrets: await listSecrets(db, userId, mk),
    });
  });

export const action = (args: ActionFunctionArgs) =>
  withSettings(args, ['PUT'], async ({ db, userId }) => {
    const body = await readJson<unknown>(args.request);
    const settings = isPlainObject(body) ? parseSettings(body) : null;

    if (!settings) {
      return Response.json({ error: 'invalid settings' }, { status: 400 });
    }

    await putSettings(db, userId, settings);

    return new Response(null, { status: 204 });
  });
