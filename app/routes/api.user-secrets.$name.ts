import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { isPlainObject, readJson } from '~/lib/.server/history/http';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { withSettings } from '~/lib/.server/settings/http';
import {
  deleteSecret,
  isGitSecretName,
  isSecretName,
  normalizeSecretValue,
  putSecret,
} from '~/lib/.server/settings/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const loader = (args: LoaderFunctionArgs) => withSettings(args, [], async () => new Response(null));

export const action = (args: ActionFunctionArgs) =>
  withSettings(args, ['PUT', 'DELETE'], async ({ db, userId }) => {
    const name = args.params.name ?? '';

    if (!isSecretName(name) || isGitSecretName(name)) {
      return Response.json({ error: 'invalid name' }, { status: 400 });
    }

    if (args.request.method === 'DELETE') {
      await deleteSecret(db, userId, name);

      return new Response(null, { status: 204 });
    }

    const body = await readJson<unknown>(args.request);
    const value = isPlainObject(body) ? normalizeSecretValue(body.value) : null;

    if (value === null) {
      return Response.json({ error: 'invalid value' }, { status: 400 });
    }

    const mk = await loadMasterKey(args.context as UsageContext);

    if (!mk) {
      return Response.json({ error: 'Key storage is not configured' }, { status: 503 });
    }

    await putSecret(db, mk, userId, name, value);

    return new Response(null, { status: 204 });
  });
