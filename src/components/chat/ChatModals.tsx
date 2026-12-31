'use client';

import type { ComponentProps, ComponentType, ReactNode } from 'react';
import dynamic from 'next/dynamic';
import type { Conversation } from '@/types';
import RenameConvModal from './RenameConvModal';
import DeleteConvModal, { type DeleteConvStrategy, type LinkedChildSummary } from './DeleteConvModal';
import DuplicateConvModal, { type DuplicateMode } from './DuplicateConvModal';
import type ResetExtractionModalType from './ResetExtractionModal';

type ResetExtractionModalProps = ComponentProps<typeof ResetExtractionModalType>;

const DefaultResetExtractionModal = dynamic(() => import('./ResetExtractionModal'));

export interface ChatModalsProps {
  renameOpen: boolean;
  renameValue: string;
  onCloseRename: () => void;
  onConfirmRename: (newTitle: string) => void | Promise<void>;
  deleteOpen: boolean;
  deleteBlockedChildren?: readonly LinkedChildSummary[] | null;
  deleteBusy?: boolean;
  onCloseDelete: () => void;
  onConfirmDelete: (strategy?: DeleteConvStrategy) => void | Promise<void>;
  onJumpToDeleteChild?: (childId: string) => void;
  duplicateOpen: boolean;
  duplicateUpToMessageId?: string;
  onCloseDuplicate: () => void;
  onConfirmDuplicate: (mode: DuplicateMode) => void | Promise<void>;
  resetExtractionOpen: boolean;
  activeConvId: string | null;
  activeConversation: Conversation | null;
  serverUnextractedCount: number;
  memoryExtractStatus: 'idle' | 'extracting' | 'done' | 'failed';
  onCloseResetExtraction: () => void;
  onSubmitResetExtraction: (messageIds: string[] | undefined, action: 'reset' | 'mark') => Promise<void>;
  onToggleIgnore: () => Promise<void>;
  onManualExtract: () => Promise<void>;
  loadExtractionStatus: ResetExtractionModalProps['loadExtractionStatus'];
  ResetExtractionModalComponent?: ComponentType<ResetExtractionModalProps>;
  children?: ReactNode;
}

export function ChatModals({
  renameOpen,
  renameValue,
  onCloseRename,
  onConfirmRename,
  deleteOpen,
  deleteBlockedChildren,
  deleteBusy,
  onCloseDelete,
  onConfirmDelete,
  onJumpToDeleteChild,
  duplicateOpen,
  duplicateUpToMessageId,
  onCloseDuplicate,
  onConfirmDuplicate,
  resetExtractionOpen,
  activeConvId,
  activeConversation,
  serverUnextractedCount,
  memoryExtractStatus,
  onCloseResetExtraction,
  onSubmitResetExtraction,
  onToggleIgnore,
  onManualExtract,
  loadExtractionStatus,
  ResetExtractionModalComponent = DefaultResetExtractionModal,
  children,
}: ChatModalsProps) {
  return (
    <>
      {renameOpen && (
        <RenameConvModal
          open={renameOpen}
          initialValue={renameValue}
          onClose={onCloseRename}
          onConfirm={onConfirmRename}
        />
      )}

      {deleteOpen && (
        <DeleteConvModal
          open={deleteOpen}
          blockedChildren={deleteBlockedChildren}
          busy={deleteBusy}
          onClose={onCloseDelete}
          onConfirm={onConfirmDelete}
          onJumpToChild={onJumpToDeleteChild}
        />
      )}

      {duplicateOpen && (
        <DuplicateConvModal
          open={duplicateOpen}
          isBranch={Boolean(duplicateUpToMessageId)}
          onClose={onCloseDuplicate}
          onConfirm={onConfirmDuplicate}
        />
      )}

      {resetExtractionOpen && (
        <ResetExtractionModalComponent
          open={resetExtractionOpen}
          conversationId={activeConvId}
          conversation={activeConversation}
          serverUnextractedCount={serverUnextractedCount}
          memoryExtractStatus={memoryExtractStatus}
          onClose={onCloseResetExtraction}
          onSubmit={onSubmitResetExtraction}
          onToggleIgnore={onToggleIgnore}
          onManualExtract={onManualExtract}
          loadExtractionStatus={loadExtractionStatus}
        />
      )}

      {children}
    </>
  );
}

export default ChatModals;
