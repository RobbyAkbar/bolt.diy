import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, DialogButton, DialogDescription, DialogRoot, DialogTitle } from '~/components/ui/Dialog';
import { t } from '~/lib/i18n';
import {
  listMembers,
  removeMember,
  setMember,
  type Member,
  type ProjectRole,
  type ProjectView,
} from '~/lib/persistence/serverProjects';

type Candidate = Omit<Member, 'role'>;

const ROLES: ProjectRole[] = ['owner', 'editor', 'reviewer', 'viewer'];

const errorText = (error: unknown) => {
  const status = (error as { status?: number }).status;

  if (status === 409) {
    return t('project.members.lastOwner');
  }

  if (status === 400) {
    return t('project.members.businessReviewer');
  }

  return error instanceof Error ? error.message : String(error);
};

function RoleSelect({
  label,
  value,
  business,
  disabled,
  onChange,
}: {
  label: string;
  value: ProjectRole;
  business: boolean;
  disabled?: boolean;
  onChange: (role: ProjectRole) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as ProjectRole)}
      className="rounded border border-bolt-elements-borderColor bg-transparent px-2 py-1 text-sm"
    >
      {ROLES.map((role) => (
        <option key={role} value={role} disabled={role === 'reviewer' && business}>
          {t(`project.role.${role}`)}
        </option>
      ))}
    </select>
  );
}

function MembersBody({ project, onClose }: { project: ProjectView; onClose: () => void }) {
  const owner = project.role === 'owner';
  const [members, setMembers] = useState<Member[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState('');
  const [newRole, setNewRole] = useState<ProjectRole>('editor');
  const latest = useRef(0);

  const refresh = useCallback(
    async (q?: string) => {
      const ticket = ++latest.current;

      try {
        const answer = await listMembers(project.id, q);

        if (ticket === latest.current) {
          setMembers(answer.members);
          setCandidates(answer.candidates ?? []);
          setPicked(answer.candidates?.[0]?.userId ?? '');
        }
      } catch (e) {
        setError(errorText(e));
      }
    },
    [project.id],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (action: () => Promise<unknown>) => {
    setError('');

    try {
      await action();
      setQuery('');
      await refresh();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const onSearch = (value: string) => {
    setQuery(value);

    if (value.trim().length >= 2) {
      void refresh(value.trim());
    } else {
      setCandidates([]);
      setPicked('');
    }
  };

  const candidate = candidates.find((c) => c.userId === picked);

  return (
    <div className="p-6 bg-white dark:bg-gray-950 text-bolt-elements-textPrimary relative z-10">
      <DialogTitle>{t('project.members.title', { name: project.name })}</DialogTitle>
      <DialogDescription className="mb-4">{t('project.members.hint')}</DialogDescription>
      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600">
          {error}
        </p>
      )}
      <ul className="mb-4 flex flex-col gap-2">
        {members.map((member) => (
          <li key={member.userId} className="flex items-center gap-2">
            <span className="flex-1 min-w-0">
              <span className="block truncate text-sm font-medium">{member.name}</span>
              {member.email && <span className="block truncate text-xs opacity-70">{member.email}</span>}
            </span>
            <RoleSelect
              label={t('project.members.roleOf', { name: member.name })}
              value={member.role}
              business={member.globalRole === 'business'}
              disabled={!owner}
              onChange={(role) => void run(() => setMember(project.id, member.userId, role))}
            />
            {owner && (
              <button
                type="button"
                aria-label={t('project.members.remove', { name: member.name })}
                onClick={() => void run(() => removeMember(project.id, member.userId))}
              >
                <span className="i-ph:trash" aria-hidden="true" />
              </button>
            )}
          </li>
        ))}
      </ul>
      {owner && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label={t('project.members.search')}
            value={query}
            onChange={(event) => onSearch(event.target.value)}
            className="flex-1 rounded border border-bolt-elements-borderColor bg-transparent px-2 py-1 text-sm"
          />
          {candidates.length > 0 && (
            <>
              <select
                aria-label={t('project.members.candidate')}
                value={picked}
                onChange={(event) => setPicked(event.target.value)}
                className="rounded border border-bolt-elements-borderColor bg-transparent px-2 py-1 text-sm"
              >
                {candidates.map((c) => (
                  <option key={c.userId} value={c.userId}>
                    {c.email ? `${c.name} (${c.email})` : c.name}
                  </option>
                ))}
              </select>
              <RoleSelect
                label={t('project.members.newRole')}
                value={newRole}
                business={candidate?.globalRole === 'business'}
                onChange={setNewRole}
              />
              <DialogButton type="primary" onClick={() => void run(() => setMember(project.id, picked, newRole))}>
                {t('project.members.add')}
              </DialogButton>
            </>
          )}
        </div>
      )}
      <div className="flex justify-end">
        <DialogButton type="secondary" onClick={onClose}>
          {t('project.members.close')}
        </DialogButton>
      </div>
    </div>
  );
}

export function MembersDialog({ project, onClose }: { project: ProjectView | null; onClose: () => void }) {
  return (
    <DialogRoot open={project !== null} onOpenChange={(open) => !open && onClose()}>
      {project && (
        <Dialog showCloseButton={false} onClose={onClose}>
          <MembersBody project={project} onClose={onClose} />
        </Dialog>
      )}
    </DialogRoot>
  );
}
