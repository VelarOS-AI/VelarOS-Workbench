import {
  type HTMLAttributes,
  memo,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArchiveIcon,
  ChatCircleTextIcon,
  FileXIcon,
  PlusIcon,
  SpinnerGapIcon,
  TerminalWindowIcon,
} from '@phosphor-icons/react'

import {
  ChatScrollNavigatorVisibilityToggle,
  createChatScrollNavigatorVisibilityStore,
  useChatScrollNavigatorHidden,
} from '@velaros-ai/ui/conversation'
import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { IconButton } from '@velaros-ai/ui/primitives/buttons/IconButton'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'
import {
  BusinessCascadingMenu,
  type BusinessCascadingMenuRenderProps,
  BusinessCascadingMenuSelectedIndicator,
} from '@velaros-ai/ui/product/menus/BusinessCascadingMenu'
import { isEmpty, toNullable } from '@velaros-ai/velaros/core'

import type { WorkbenchAgentEngineId } from '@shared/workbenchConversation'

import {
  useWorkbenchChatProjectRuntime,
  type WorkbenchBrowserElementSelectionDelivery,
  type WorkbenchChatFileChangeEntry,
  type WorkbenchChatFileReferenceDelivery,
  type WorkbenchChatRunChangesTarget,
  type WorkbenchChatSessionGroup,
  type WorkbenchChatSessionMember,
  WorkbenchChatSessionSurface,
} from '../composition/WorkbenchChatProvider'
import { useWorkbenchProductRuntime } from '../composition/WorkbenchProductRuntimeProvider'
import { useWorkbenchI18n } from '../i18n/WorkbenchLocalizationProvider'
import {
  getMostRecentlyUpdatedWorkbenchProjectChatGroup,
  isWorkbenchProjectChatGroup,
} from '../models/chat/workbenchChatSessionGroups'
import { WorkbenchAgentEngineBrandIcon } from '../runtime/conversation/WorkbenchAgentEngineBrandIcon'

import { WorkbenchContextMenu } from './chrome/WorkbenchContextMenu'

type WorkbenchChatFolderGroup = WorkbenchChatSessionGroup
type WorkbenchChatFolderMember = WorkbenchChatSessionMember

const EmptyWorkbenchBrowserElementSelections: readonly WorkbenchBrowserElementSelectionDelivery[] =
  []
const EmptyWorkbenchChatFileReferences: readonly WorkbenchChatFileReferenceDelivery[] = []
/** 楼层导航默认收起：侧栏窄，常驻的一列按钮压着正文；要用时点标题栏的开关。 */
const WorkbenchChatScrollNavigatorVisibility = createChatScrollNavigatorVisibilityStore(true)

export interface WorkbenchChatPanelProps {
  projectRoot: string
  agentConsole?: { open: boolean; onToggle: () => void }
  currentFilePath: Nullable<string>
  openFilePaths: readonly string[]
  pendingBrowserElementSelections?: readonly WorkbenchBrowserElementSelectionDelivery[]
  onBrowserElementSelectionsConsumed?: (deliveryIds: readonly string[]) => void
  pendingFileReferences?: readonly WorkbenchChatFileReferenceDelivery[]
  onFileReferencesConsumed?: (deliveryIds: readonly string[]) => void
  onOpenFileChange?: (entry: WorkbenchChatFileChangeEntry) => void | Promise<void>
  onOpenWorkspacePath?: (path: string) => unknown
  onReviewFileChanges?: (entries: readonly WorkbenchChatFileChangeEntry[]) => void | Promise<void>
  onReviewRunChanges?: (target: WorkbenchChatRunChangesTarget) => void
  onArchiveError?: (error: unknown) => void
}

interface WorkbenchChatSessionMenuProps {
  engineId: Nullable<WorkbenchAgentEngineId>
  activeMemberSessionId: string
  currentTitle: string
  disabled: boolean
  fallbackTitle: string
  members: WorkbenchChatFolderMember[]
  open: boolean
  title: string
  onOpenChange: (open: boolean) => void
  onContextMember: (member: WorkbenchChatFolderMember, x: number, y: number) => void
  onSelectMember: (member: WorkbenchChatFolderMember) => void
}

function normalizeWorkbenchProjectRoot(projectRoot: string): string {
  return projectRoot.trim()
}

function isWorkbenchChatSessionGroup(
  group: WorkbenchChatFolderGroup,
  projectRoot: string
): boolean {
  return isWorkbenchProjectChatGroup(group, projectRoot)
}

function getWorkbenchChatProjectMembers(
  group: Nullable<WorkbenchChatFolderGroup>,
  projectRoot: string
): WorkbenchChatFolderMember[] {
  if (!group) return []

  return group.members.filter((member) => member.workspaceRoot?.trim() === projectRoot)
}

function getWorkbenchChatActiveMember(
  group: WorkbenchChatFolderGroup
): WorkbenchChatFolderMember | undefined {
  return (
    group.members.find((member) => member.itemId === group.activeMemberItemId) ?? group.members[0]
  )
}

function getWorkbenchChatActiveProjectMember(
  group: Nullable<WorkbenchChatFolderGroup>,
  projectRoot: string
): WorkbenchChatFolderMember | undefined {
  if (!group) return undefined

  const activeMember = getWorkbenchChatActiveMember(group)
  if (activeMember?.workspaceRoot?.trim() === projectRoot) return activeMember

  return getWorkbenchChatProjectMembers(group, projectRoot)[0]
}

function resolveWorkbenchChatSessionLabel(
  member: WorkbenchChatFolderMember,
  fallbackTitle: string
): string {
  return member.title.trim() || member.workspaceTitle.trim() || fallbackTitle
}

function WorkbenchChatSessionMenu({
  engineId,
  activeMemberSessionId,
  currentTitle,
  disabled,
  fallbackTitle,
  members,
  open,
  title,
  onOpenChange,
  onSelectMember,
  onContextMember,
}: WorkbenchChatSessionMenuProps): ReactElement {
  const styles = useWorkbenchProductRuntime().ui.chatPanel
  const renderItems = (menu: BusinessCascadingMenuRenderProps): ReactElement => {
    const primaryPanelProps = menu.getPrimaryPanelProps({
      role: 'menu',
      className: styles.workbenchChatSessionMenuList,
    }) as unknown as HTMLAttributes<HTMLDivElement>

    return (
      <div {...primaryPanelProps}>
        {isEmpty(members) ? (
          <Button
            variant="ghost"
            size="block"
            className={styles.workbenchChatSessionMenuItem}
            disabled
          >
            <span className={styles.workbenchChatSessionMenuText}>
              <span className={styles.workbenchChatSessionMenuTitle}>{fallbackTitle}</span>
            </span>
          </Button>
        ) : (
          members.map((member) => {
            const active = member.memberSessionId === activeMemberSessionId

            return (
              <Button
                key={member.memberSessionId}
                variant="ghost"
                size="block"
                {...menu.getLeafItemProps<HTMLButtonElement>({
                  className: styles.workbenchChatSessionMenuItem,
                  role: 'menuitem',
                })}
                data-active={active}
                data-damaged={member.damaged}
                aria-disabled={(member.damaged && member.isEmpty) || undefined}
                onContextMenu={(event) => {
                  if (!member.damaged) return
                  event.preventDefault()
                  event.stopPropagation()
                  menu.close()
                  onContextMember(member, event.clientX, event.clientY)
                }}
                onClick={() => {
                  if (member.damaged && member.isEmpty) return
                  menu.close()
                  onSelectMember(member)
                }}
              >
                {member.damaged && <FileXIcon size={16} aria-hidden />}
                <span className={styles.workbenchChatSessionMenuText}>
                  <span className={styles.workbenchChatSessionMenuTitle}>
                    {resolveWorkbenchChatSessionLabel(member, fallbackTitle)}
                  </span>
                </span>
                {active && (
                  <BusinessCascadingMenuSelectedIndicator
                    menu={menu}
                    className={styles.workbenchChatSessionMenuCheck}
                    size={12}
                  />
                )}
              </Button>
            )
          })
        )}
      </div>
    )
  }

  return (
    <BusinessCascadingMenu
      open={open}
      onOpenChange={onOpenChange}
      activeSubmenuId={null}
      onActiveSubmenuChange={() => undefined}
      onCloseSubmenus={() => undefined}
      anchorClassName={styles.workbenchChatSessionMenuAnchor}
      className={styles.workbenchChatSessionMenuPanel}
      side="bottom"
      align="start"
      sideOffset={8}
      widthStrategy="content"
      anchor={({ getAnchorProps }) => (
        <Button
          {...getAnchorProps<HTMLButtonElement>({
            disabled,
          })}
          variant="ghost"
          size="sm"
          hoverBackground={false}
          className={styles.workbenchChatSessionMenuButton}
          title={title}
          aria-label={title}
          data-open={open}
          disabled={disabled}
        >
          {members.some(
            (member) => member.memberSessionId === activeMemberSessionId && member.damaged
          ) ? (
            <FileXIcon size={16} aria-hidden />
          ) : engineId ? (
            <WorkbenchAgentEngineBrandIcon engineId={engineId} size={16} />
          ) : (
            <ChatCircleTextIcon
              className={styles.workbenchChatSessionMenuIcon}
              size={16}
              weight="duotone"
            />
          )}
          <span className={styles.workbenchChatSessionCurrentTitle}>{currentTitle}</span>
        </Button>
      )}
    >
      {renderItems}
    </BusinessCascadingMenu>
  )
}

export const WorkbenchChatPanel = memo(function WorkbenchChatPanel({
  projectRoot,
  agentConsole,
  currentFilePath,
  openFilePaths,
  pendingBrowserElementSelections = EmptyWorkbenchBrowserElementSelections,
  onBrowserElementSelectionsConsumed,
  pendingFileReferences = EmptyWorkbenchChatFileReferences,
  onFileReferencesConsumed,
  onOpenFileChange,
  onOpenWorkspacePath,
  onReviewFileChanges,
  onReviewRunChanges,
  onArchiveError,
}: WorkbenchChatPanelProps): ReactElement {
  const styles = useWorkbenchProductRuntime().ui.chatPanel
  const normalizedProjectRoot = normalizeWorkbenchProjectRoot(projectRoot)
  const { t } = useWorkbenchI18n()
  const chat = useWorkbenchChatProjectRuntime(normalizedProjectRoot)
  const { currentSession } = chat
  const { activeMemberSessionId, activeSessionId, deletingSessionId, diskSessionHydrated, groups } =
    chat.sessionList
  const { addProjectSession, archiveSession, selectSession, startProjectChat } = chat.actions
  const [archiveTarget, setArchiveTarget] = useState<WorkbenchChatFolderMember | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    member: WorkbenchChatFolderMember
    x: number
    y: number
  } | null>(null)
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false)
  const scrollNavigatorHidden = useChatScrollNavigatorHidden(WorkbenchChatScrollNavigatorVisibility)
  const pendingStartFolderIdRef = useRef<Nullable<string>>(null)
  const restoredProjectRootRef = useRef<Nullable<string>>(null)
  const [pendingStartFolderId, setPendingStartFolderId] = useState<Nullable<string>>(null)

  const workbenchChatSessionGroups = useMemo(
    () => groups.filter((group) => isWorkbenchChatSessionGroup(group, normalizedProjectRoot)),
    [groups, normalizedProjectRoot]
  )
  const workbenchProjectFolderGroup = useMemo(
    () => getMostRecentlyUpdatedWorkbenchProjectChatGroup(workbenchChatSessionGroups),
    [workbenchChatSessionGroups]
  )
  const agentSessionIds = useMemo(
    () =>
      new Set(
        chat.sessions
          .filter((session) => session.engine?.id === currentSession.engine?.id)
          .map((session) => session.id)
      ),
    [chat.sessions, currentSession.engine?.id]
  )
  const workbenchProjectChatMembers = useMemo(
    () =>
      getWorkbenchChatProjectMembers(
        toNullable(workbenchProjectFolderGroup),
        normalizedProjectRoot
      ).filter((member) => agentSessionIds.has(member.memberSessionId)),
    [agentSessionIds, normalizedProjectRoot, workbenchProjectFolderGroup]
  )
  const activeGroup = workbenchProjectFolderGroup
  const activeProjectMember = getWorkbenchChatActiveProjectMember(
    toNullable(activeGroup),
    normalizedProjectRoot
  )
  const activeGroupLabel = activeProjectMember
    ? resolveWorkbenchChatSessionLabel(activeProjectMember, t('sidebar.newChat'))
    : t('sidebar.newChat')
  const activeGroupId = activeGroup?.folderId ?? ''
  const isActiveWorkbenchChatSessionUnstarted = !!activeProjectMember && activeProjectMember.isEmpty
  const isActiveGroupStreaming = workbenchProjectChatMembers.some((member) => member.isStreaming)
  const isDeletingActiveGroup = !!activeGroup && deletingSessionId === activeGroup.folderId
  const isDeleteDisabled = !activeGroup || isActiveGroupStreaming || !!deletingSessionId
  const isStartNewChatDisabled =
    !normalizedProjectRoot || !!pendingStartFolderId || isActiveWorkbenchChatSessionUnstarted
  const ready =
    !!activeGroup &&
    activeGroup.folderId === activeSessionId &&
    currentSession.kind === 'chat' &&
    currentSession.folderId === activeGroup.folderId &&
    currentSession.rootPath?.trim() === normalizedProjectRoot

  const selectWorkbenchChatSessionMember = useCallback(
    (member: WorkbenchChatFolderMember): void => {
      if (!workbenchProjectFolderGroup) return

      selectSession(workbenchProjectFolderGroup.folderId, member.memberSessionId)
    },
    [selectSession, workbenchProjectFolderGroup]
  )

  const startWorkbenchChatSession = useCallback(async (): Promise<Nullable<string>> => {
    if (!normalizedProjectRoot) return null
    if (pendingStartFolderIdRef.current) return null

    if (workbenchProjectFolderGroup) {
      pendingStartFolderIdRef.current = workbenchProjectFolderGroup.folderId
      setPendingStartFolderId(workbenchProjectFolderGroup.folderId)
      try {
        const added = await addProjectSession(
          workbenchProjectFolderGroup.folderId,
          normalizedProjectRoot
        )
        return added ? workbenchProjectFolderGroup.folderId : null
      } finally {
        pendingStartFolderIdRef.current = null
        setPendingStartFolderId(null)
      }
    }

    const createdFolderId = startProjectChat(normalizedProjectRoot)
    pendingStartFolderIdRef.current = createdFolderId
    setPendingStartFolderId(createdFolderId)
    return createdFolderId
  }, [addProjectSession, normalizedProjectRoot, startProjectChat, workbenchProjectFolderGroup])

  useEffect(() => {
    if (pendingStartFolderIdRef.current === activeGroupId) {
      pendingStartFolderIdRef.current = null
      setPendingStartFolderId(null)
    }
  }, [activeGroupId])

  useEffect(() => {
    if (!normalizedProjectRoot || !diskSessionHydrated) return
    if (restoredProjectRootRef.current === normalizedProjectRoot) return

    restoredProjectRootRef.current = normalizedProjectRoot

    if (workbenchProjectFolderGroup) {
      const targetMember = getWorkbenchChatActiveProjectMember(
        workbenchProjectFolderGroup,
        normalizedProjectRoot
      )
      if (targetMember && workbenchProjectFolderGroup.folderId !== activeSessionId) {
        selectWorkbenchChatSessionMember(targetMember)
      }
      return
    }

    if (activeGroupId) return

    void startWorkbenchChatSession()
  }, [
    activeGroupId,
    activeSessionId,
    diskSessionHydrated,
    normalizedProjectRoot,
    selectWorkbenchChatSessionMember,
    startWorkbenchChatSession,
    workbenchProjectFolderGroup,
  ])

  const handleStartNewChat = (): void => {
    if (isStartNewChatDisabled) return

    void startWorkbenchChatSession()
    setArchiveTarget(null)
    setSessionMenuOpen(false)
  }

  const handleArchiveSession = async (): Promise<void> => {
    if (!archiveTarget || archiveTarget.isStreaming || deletingSessionId) return

    try {
      await archiveSession(archiveTarget.memberSessionId)
      setArchiveTarget(null)
    } catch (error) {
      onArchiveError?.(error)
    }
  }

  return (
    <section
      className={`${styles.workbenchChatPanel} ${styles.toolWindowPanel}`}
      aria-label={t('workbench.aiChatToolWindow')}
      data-workbench-agent-private
    >
      <header className={styles.workbenchChatTopBar}>
        <div className={styles.workbenchChatLeading}>
          <WorkbenchChatSessionMenu
            engineId={currentSession.engine?.id ?? null}
            activeMemberSessionId={activeMemberSessionId}
            currentTitle={activeGroupLabel}
            disabled={!normalizedProjectRoot || isEmpty(workbenchProjectChatMembers)}
            fallbackTitle={t('sidebar.newChat')}
            members={workbenchProjectChatMembers}
            open={sessionMenuOpen}
            title={t('workbench.chatSessionSelect')}
            onOpenChange={setSessionMenuOpen}
            onSelectMember={selectWorkbenchChatSessionMember}
            onContextMember={(member, x, y) => setContextMenu({ member, x, y })}
          />
          <IconButton
            variant="ghost"
            size="icon-sm"
            hoverBackground={false}
            className={styles.workbenchChatIconButton}
            label={t('workbench.newChatSession')}
            title={t('workbench.newChatSession')}
            disabled={isStartNewChatDisabled}
            data-active={!!pendingStartFolderId}
            onClick={handleStartNewChat}
          >
            <PlusIcon size={15} weight="bold" />
          </IconButton>
        </div>
        {currentSession.messages.length > 0 && (
          <ChatScrollNavigatorVisibilityToggle
            hoverBackground={false}
            className={styles.workbenchChatIconButton}
            hidden={scrollNavigatorHidden}
            label={t('chat.toggleScrollNavigator')}
            onHiddenChange={WorkbenchChatScrollNavigatorVisibility.setHidden}
          />
        )}
        {agentConsole && (
          <IconButton
            variant="ghost"
            size="icon-sm"
            hoverBackground={false}
            className={styles.workbenchChatIconButton}
            label={t('workbench.agentConsole')}
            title={t(
              agentConsole.open ? 'workbench.hideAgentConsole' : 'workbench.showAgentConsole'
            )}
            aria-pressed={agentConsole.open}
            data-active={agentConsole.open}
            onClick={agentConsole.onToggle}
          >
            <TerminalWindowIcon size={15} />
          </IconButton>
        )}
        <IconButton
          variant="ghost"
          size="icon-sm"
          hoverBackground={false}
          className={styles.workbenchChatIconButton}
          label={t('workbench.archiveChatSession')}
          title={t('workbench.archiveChatSession')}
          disabled={isDeleteDisabled}
          onClick={() => setArchiveTarget(activeProjectMember ?? null)}
        >
          {isDeletingActiveGroup ? (
            <SpinnerGapIcon size={15} className={styles.spinIcon} />
          ) : (
            <ArchiveIcon size={15} />
          )}
        </IconButton>
      </header>
      <div className={styles.workbenchChatBody}>
        {ready ? (
          <WorkbenchChatSessionSurface
            conversationRefreshKey={currentSession.id}
            scrollNavigatorHidden={scrollNavigatorHidden}
            projectRoot={normalizedProjectRoot}
            currentFilePath={currentFilePath}
            openFilePaths={openFilePaths}
            pendingBrowserElementSelections={pendingBrowserElementSelections}
            onBrowserElementSelectionsConsumed={onBrowserElementSelectionsConsumed}
            pendingFileReferences={pendingFileReferences}
            onFileReferencesConsumed={onFileReferencesConsumed}
            onOpenFileChange={onOpenFileChange}
            onOpenWorkspacePath={onOpenWorkspacePath}
            onReviewFileChanges={onReviewFileChanges}
            onReviewRunChanges={onReviewRunChanges}
          />
        ) : (
          <div className={styles.workbenchChatLoading}>
            <SpinnerGapIcon size={16} className={styles.spinIcon} />
            <Text tone="caption">{t('chat.running')}</Text>
          </div>
        )}
      </div>
      {contextMenu && (
        <WorkbenchContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          ariaLabel={t('workbench.chatSessionSelect')}
          onDismiss={() => setContextMenu(null)}
          items={[
            {
              id: 'archive',
              label: t('sidebar.archiveConfirmAction'),
              icon: <ArchiveIcon size={15} />,
              onSelect: () => setArchiveTarget(contextMenu.member),
            },
          ]}
        />
      )}
      <Dialog
        open={!!archiveTarget}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null)
        }}
      >
        <DialogContent
          showClose={!isDeletingActiveGroup}
          className="velar-confirm-dialog"
          onInteractOutside={(event) => {
            event.preventDefault()
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t('sidebar.archiveDialogTitle', {
                title: archiveTarget
                  ? resolveWorkbenchChatSessionLabel(archiveTarget, t('sidebar.newChat'))
                  : activeGroupLabel,
              })}
            </DialogTitle>
            <DialogDescription>{t('sidebar.archiveDialogDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={isDeletingActiveGroup}
              onClick={() => setArchiveTarget(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!archiveTarget || archiveTarget.isStreaming || !!deletingSessionId}
              onClick={() => void handleArchiveSession()}
            >
              {isDeletingActiveGroup && <SpinnerGapIcon size={14} className={styles.spinIcon} />}
              {isDeletingActiveGroup
                ? t('sidebar.archivePendingAction')
                : t('sidebar.archiveConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
})
