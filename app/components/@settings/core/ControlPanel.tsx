import { useStore } from '@nanostores/react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { useState, useEffect, useRef } from 'react';
import { AvatarDropdown } from './AvatarDropdown';
import { TAB_LABELS, TAB_ICONS, TAB_DESCRIPTIONS } from './constants';
import type { TabType, Profile } from './types';
import { SettingsPageHeader } from '~/components/@settings/shared/SettingsPage';
import { TabTile } from '~/components/@settings/shared/components/TabTile';

// Import all tab components
import ConnectorsTab from '~/components/@settings/tabs/connectors/ConnectorsTab';
import { DataTab } from '~/components/@settings/tabs/data/DataTab';
import { EventLogsTab } from '~/components/@settings/tabs/event-logs/EventLogsTab';
import FeaturesTab from '~/components/@settings/tabs/features/FeaturesTab';
import GitHubTab from '~/components/@settings/tabs/github/GitHubTab';
import GitLabTab from '~/components/@settings/tabs/gitlab/GitLabTab';
import McpTab from '~/components/@settings/tabs/mcp/McpTab';
import NetlifyTab from '~/components/@settings/tabs/netlify/NetlifyTab';
import NotificationsTab from '~/components/@settings/tabs/notifications/NotificationsTab';
import PluginTab from '~/components/@settings/tabs/plugins/PluginTab';
import ProfileTab from '~/components/@settings/tabs/profile/ProfileTab';
import CloudProvidersTab from '~/components/@settings/tabs/providers/cloud/CloudProvidersTab';
import LocalProvidersTab from '~/components/@settings/tabs/providers/local/LocalProvidersTab';
import SettingsTab from '~/components/@settings/tabs/settings/SettingsTab';
import SupabaseTab from '~/components/@settings/tabs/supabase/SupabaseTab';
import VercelTab from '~/components/@settings/tabs/vercel/VercelTab';
import { DialogTitle } from '~/components/ui/Dialog';
import { DocumentationPanel } from '~/components/ui/DocumentationPanel';
import { useConnectionStatus } from '~/lib/hooks/useConnectionStatus';
import { useFeatures } from '~/lib/hooks/useFeatures';
import { useNotifications } from '~/lib/hooks/useNotifications';
import { profileStore } from '~/lib/stores/profile';
import { classNames } from '~/utils/classNames';

interface ControlPanelProps {
  open: boolean;
  onClose: () => void;
  initialTab?: TabType;
}

// Beta status for experimental features
const BETA_TABS = new Set<TabType>(['local-providers', 'mcp']);

const BetaLabel = () => (
  <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded-full bg-accent-500/10 dark:bg-accent-500/20">
    <span className="text-[10px] font-medium text-accent-600 dark:text-accent-400">BETA</span>
  </div>
);

const NAV_GROUPS: { label: string; tabs: TabType[] }[] = [
  { label: 'Preferences', tabs: ['settings'] },
  { label: 'Account', tabs: ['profile', 'notifications'] },
  { label: 'Workspace', tabs: ['features', 'data', 'event-logs'] },
  { label: 'AI Providers', tabs: ['cloud-providers', 'local-providers'] },
  { label: 'Integrations', tabs: ['connectors', 'mcp'] },
  { label: 'Extensions', tabs: ['plugins'] },
];

export const ControlPanel = ({ open, onClose, initialTab }: ControlPanelProps) => {
  // State
  const [activeTab, setActiveTab] = useState<TabType | null>(null);
  const [loadingTab, setLoadingTab] = useState<TabType | null>(null);
  const [isDocumentationOpen, setIsDocumentationOpen] = useState(false);
  const [hasVisitedCloudProviders, setHasVisitedCloudProviders] = useState(false);

  // Bumped on every nav click so re-clicking the current tab resets its inner view (e.g. Setup Guide)
  const [tabVisit, setTabVisit] = useState(0);
  const mainRef = useRef<HTMLElement>(null);

  // A shared scroll container would otherwise carry one tab's scroll position into the next
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [activeTab, tabVisit]);

  // Store values
  const profile = useStore(profileStore) as Profile;

  // Status hooks
  const { hasNewFeatures, unviewedFeatures, acknowledgeAllFeatures } = useFeatures();
  const { hasUnreadNotifications, unreadNotifications, markAllAsRead } = useNotifications();
  const { hasConnectionIssues, currentIssue, acknowledgeIssue } = useConnectionStatus();

  // Reset to default view when modal opens/closes
  useEffect(() => {
    if (!open) {
      // Reset when closing
      setActiveTab(null);
      setLoadingTab(null);
    } else {
      // When opening, set initial tab if provided
      if (initialTab) {
        setActiveTab(initialTab);
        setLoadingTab(null);

        if (initialTab === 'cloud-providers') {
          setHasVisitedCloudProviders(true);
        }
      } else {
        setActiveTab(null);
      }
    }
  }, [open, initialTab]);

  // Handle closing
  const handleClose = () => {
    setActiveTab(null);
    setLoadingTab(null);
    onClose();
  };

  // Handlers
  const getTabComponent = (tabId: TabType) => {
    switch (tabId) {
      case 'profile':
        return <ProfileTab />;
      case 'settings':
        return <SettingsTab />;
      case 'notifications':
        return <NotificationsTab />;
      case 'features':
        return <FeaturesTab />;
      case 'data':
        return <DataTab />;
      case 'cloud-providers':
        return <CloudProvidersTab />;
      case 'local-providers':
        return <LocalProvidersTab />;
      case 'connectors':
        return <ConnectorsTab />;
      case 'github':
        return <GitHubTab />;
      case 'gitlab':
        return <GitLabTab />;
      case 'supabase':
        return <SupabaseTab />;
      case 'vercel':
        return <VercelTab />;
      case 'netlify':
        return <NetlifyTab />;
      case 'event-logs':
        return <EventLogsTab />;
      case 'mcp':
        return <McpTab />;
      case 'plugins':
        return <PluginTab />;

      default:
        return null;
    }
  };

  const getTabUpdateStatus = (tabId: TabType): boolean => {
    switch (tabId) {
      case 'features':
        return hasNewFeatures;
      case 'notifications':
        return hasUnreadNotifications;
      case 'connectors':
      case 'github':
      case 'gitlab':
      case 'supabase':
      case 'vercel':
      case 'netlify':
        return hasConnectionIssues;
      default:
        return false;
    }
  };

  const getStatusMessage = (tabId: TabType): string => {
    switch (tabId) {
      case 'features':
        return `${unviewedFeatures.length} new feature${unviewedFeatures.length === 1 ? '' : 's'} to explore`;
      case 'notifications':
        return `${unreadNotifications.length} unread notification${unreadNotifications.length === 1 ? '' : 's'}`;
      case 'connectors':
      case 'github':
      case 'gitlab':
      case 'supabase':
      case 'vercel':
      case 'netlify':
        return currentIssue === 'disconnected'
          ? 'Connection lost'
          : currentIssue === 'high-latency'
            ? 'High latency detected'
            : 'Connection issues detected';
      default:
        return '';
    }
  };

  const handleTabClick = (tabId: TabType) => {
    setLoadingTab(tabId);
    setActiveTab(tabId);
    setTabVisit((visit) => visit + 1);

    if (tabId === 'cloud-providers') {
      setHasVisitedCloudProviders(true);
    }

    // Acknowledge notifications based on tab
    switch (tabId) {
      case 'features':
        acknowledgeAllFeatures();
        break;
      case 'notifications':
        markAllAsRead();
        break;
      case 'connectors':
      case 'github':
      case 'gitlab':
      case 'supabase':
      case 'vercel':
      case 'netlify':
        acknowledgeIssue();
        break;
    }

    // Clear loading state after a delay
    setTimeout(() => setLoadingTab(null), 500);
  };

  const navigationTabs = NAV_GROUPS.map((group) => ({
    ...group,
    tabs: group.tabs.filter((id) => id !== 'notifications' || profile?.preferences?.notifications !== false),
  }));

  return (
    <RadixDialog.Root open={open}>
      <RadixDialog.Portal>
        <div className="fixed inset-0 flex items-center justify-center z-[100] modern-scrollbar">
          <RadixDialog.Overlay className="modal-overlay absolute inset-0 bg-black/70 dark:bg-black/80 backdrop-blur-sm transition-opacity duration-200" />

          <RadixDialog.Content
            aria-describedby={undefined}
            onEscapeKeyDown={handleClose}
            onPointerDownOutside={handleClose}
            className="relative z-[101]"
          >
            <div
              className={classNames(
                'w-[min(1440px,calc(100vw-2rem))] h-[90vh]',
                'bg-bolt-elements-background-depth-1 text-bolt-elements-textPrimary',
                'rounded-2xl shadow-2xl',
                'border border-bolt-elements-borderColor',
                'flex flex-col overflow-hidden',
                'relative',
                'transform transition-all duration-200 ease-out',
                open ? 'opacity-100 scale-100 translate-y-0' : 'opacity-0 scale-95 translate-y-4',
              )}
            >
              <div className="relative z-10 flex h-full min-h-0">
                <aside className="flex w-[248px] shrink-0 flex-col border-r border-bolt-elements-borderColor bg-bolt-elements-background-depth-2">
                  <button
                    onClick={handleClose}
                    className="mx-4 mt-4 flex appearance-none items-center gap-2 border-0 border-b border-solid border-bolt-elements-borderColor bg-transparent px-2 pb-5 pt-2 text-left text-sm font-semibold text-bolt-elements-textPrimary hover:text-bolt-elements-item-contentAccent"
                  >
                    <span className="i-ph:arrow-left w-4 h-4" /> Back
                  </button>
                  <nav className="min-h-0 flex-1 overflow-y-auto modern-scrollbar px-3 py-4">
                    {navigationTabs.map((group) => (
                      <div key={group.label} className="mb-5">
                        <p className="mb-2 px-2 text-[11px] font-medium uppercase tracking-wide text-bolt-elements-textTertiary">
                          {group.label}
                        </p>
                        {group.tabs.map((tabId) => {
                          const Icon = TAB_ICONS[tabId];
                          const selected = activeTab === tabId;

                          return (
                            <button
                              key={tabId}
                              onClick={() => handleTabClick(tabId)}
                              className={classNames(
                                'flex w-full appearance-none items-center gap-3 rounded-md border-0 px-2 py-2 text-left text-sm transition-colors',
                                selected
                                  ? 'bg-bolt-elements-item-backgroundAccent text-bolt-elements-item-contentAccent'
                                  : 'bg-transparent text-bolt-elements-textSecondary hover:bg-bolt-elements-item-backgroundActive hover:text-bolt-elements-textPrimary',
                              )}
                            >
                              <Icon className="h-4 w-4" /> {TAB_LABELS[tabId]}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </nav>
                  <div className="flex h-16 items-center border-t border-bolt-elements-borderColor px-3">
                    <AvatarDropdown onSelectTab={handleTabClick} onOpenDocs={() => setIsDocumentationOpen(true)} />
                  </div>
                </aside>
                <main ref={mainRef} className="min-w-0 flex-1 overflow-y-auto modern-scrollbar p-6 md:px-10 md:py-8">
                  {activeTab && activeTab !== 'cloud-providers' ? (
                    <div key={`${activeTab}-${tabVisit}`} className="mx-auto max-w-5xl">
                      <SettingsPageHeader title={TAB_LABELS[activeTab]} description={TAB_DESCRIPTIONS[activeTab]} />
                      {getTabComponent(activeTab)}
                    </div>
                  ) : !activeTab ? (
                    <div className="mx-auto max-w-5xl">
                      <DialogTitle className="mb-1 text-2xl font-semibold text-bolt-elements-textPrimary">
                        Control Panel
                      </DialogTitle>
                      <p className="mb-6 text-sm text-bolt-elements-textSecondary">
                        Manage your account, preferences, providers, and connected services.
                      </p>
                      {/* Same groups and order as the sidebar, so the overview and the nav never disagree */}
                      <div className="space-y-6">
                        {navigationTabs.map((group) => (
                          <section key={group.label}>
                            <h2 className="mb-2 text-[11px] font-medium uppercase tracking-wide text-bolt-elements-textTertiary">
                              {group.label}
                            </h2>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                              {group.tabs.map((tabId, index) => (
                                <div
                                  key={tabId}
                                  className="relative min-h-[140px]"
                                  style={{
                                    animationDelay: `${index * 30}ms`,
                                    animation: open ? 'fadeInUp 200ms ease-out forwards' : 'none',
                                  }}
                                >
                                  <TabTile
                                    tab={{ id: tabId, visible: true, window: 'user', order: index }}
                                    onClick={() => handleTabClick(tabId)}
                                    isActive={activeTab === tabId}
                                    hasUpdate={getTabUpdateStatus(tabId)}
                                    statusMessage={getStatusMessage(tabId)}
                                    description={TAB_DESCRIPTIONS[tabId]}
                                    isLoading={loadingTab === tabId}
                                    className="h-full relative"
                                  />
                                  {BETA_TABS.has(tabId) && <BetaLabel />}
                                </div>
                              ))}
                            </div>
                          </section>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {hasVisitedCloudProviders && (
                    <div
                      aria-hidden={activeTab !== 'cloud-providers'}
                      className={classNames('mx-auto max-w-5xl', activeTab !== 'cloud-providers' && 'hidden')}
                    >
                      <SettingsPageHeader
                        title={TAB_LABELS['cloud-providers']}
                        description={TAB_DESCRIPTIONS['cloud-providers']}
                      />
                      <CloudProvidersTab />
                    </div>
                  )}
                </main>
              </div>
            </div>
          </RadixDialog.Content>
        </div>
      </RadixDialog.Portal>
      <DocumentationPanel open={isDocumentationOpen} onClose={() => setIsDocumentationOpen(false)} />
    </RadixDialog.Root>
  );
};
