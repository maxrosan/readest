import clsx from 'clsx';
import React from 'react';
import { PiNotebook } from 'react-icons/pi';
import { useTranslation } from '@/hooks/useTranslation';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';

interface SectionNotebookButtonProps {
  bookKey: string;
  /** The section being read, whose notebook it opens. */
  currentSection: NotebookSection | null;
}

/** Where focus goes back to when a notebook closes. */
export const notebookButtonSelector = (bookKey: string) =>
  `[data-section-notebook-button="${CSS.escape(bookKey)}"]`;

/**
 * Opens and closes the notebook of the section being read. There is none
 * where the book's space is too narrow for a notebook; what is in them is
 * still kept and synced there.
 */
const SectionNotebookButton: React.FC<SectionNotebookButtonProps> = ({
  bookKey,
  currentSection,
}) => {
  const _ = useTranslation();
  const iconSize = useResponsiveSize(18);
  const canOpen = useSectionNotebookStore((s) => s.canOpenNotebook(bookKey));
  const isOpen = useSectionNotebookStore((s) => !!s.panels[bookKey]);
  if (!canOpen || !currentSection) return null;

  const toggle = () => {
    const { openNotebook, closeNotebook } = useSectionNotebookStore.getState();
    if (isOpen) closeNotebook(bookKey);
    else openNotebook(bookKey, currentSection);
  };

  return (
    <button
      type='button'
      data-section-notebook-button={bookKey}
      aria-label={_('Section Notebook')}
      title={_('Section Notebook')}
      aria-pressed={isOpen}
      className={clsx(
        'touch-target btn btn-ghost h-8 min-h-8 w-8 p-0',
        isOpen && 'bg-base-300/50 border-base-content border',
      )}
      onClick={toggle}
    >
      <PiNotebook size={iconSize} />
    </button>
  );
};

export default SectionNotebookButton;
