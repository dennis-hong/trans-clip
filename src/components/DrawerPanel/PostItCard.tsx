import { memo } from "react";
import { Button, Icon, IconButton, Kbd } from "@/components/common";
import type { TextClip } from "@/types";

interface PostItCardProps {
  item: TextClip;
  index?: number;
  /** Optional note color class (note-yellow, note-blue, …); defaults to a stable color per item. */
  color?: string;
  onCopy: (item: TextClip) => void;
  onPaste?: (item: TextClip) => void;
  onDelete: (id: string) => void;
  onTogglePin: (id: string) => void;
  onTranslate?: (item: TextClip) => void;
  onPolish?: (item: TextClip) => void;
  onEdit?: (item: TextClip) => void;
  showPasteButton?: boolean;
}

/** Width of a note in the drawer strip (px). Keep in sync with keyboard scrolling. */
export const POSTIT_CARD_WIDTH = 204;

const COLORS = [
  "note-yellow",
  "note-blue",
  "note-green",
  "note-pink",
  "note-purple",
  "note-orange",
];

function getColorFromId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  const colorIndex = Math.abs(hash) % COLORS.length;
  return COLORS[colorIndex] || "note-yellow";
}

export function formatTime(dateStr: string) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 1) return "방금";
  if (diffMins < 60) return `${diffMins}분 전`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}시간 전`;
  const diffDays = Math.floor(diffHours / 24);
  return diffDays === 1 ? "어제" : `${diffDays}일 전`;
}

// Extract title from content (first line or first 30 chars)
function getTitle(content: string): string {
  const firstLine = (content.trim().split("\n", 1)[0] ?? "").trim();
  if (firstLine.length <= 30) return firstLine;
  return firstLine.substring(0, 27) + "...";
}

export const PostItCard = memo(function PostItCard({ item, index, color, onCopy, onPaste, onDelete, onTogglePin, onTranslate, onPolish, onEdit, showPasteButton }: PostItCardProps) {
  const cardColor = color || getColorFromId(item.id);
  const title = item.protected ? "🔒 " + item.contentPreview : getTitle(item.content);
  const trimmed = item.content.trim();
  const body = item.protected ? "••••••••••••••••\n암호화된 기록" : trimmed.slice(trimmed.startsWith(title) ? title.length : 27).trimStart();

  return (
    <div
      className={`group note ${cardColor} ${item.isPinned ? "note-pinned" : ""} h-full cursor-default px-3.5 pb-2 pt-3.5`}
      style={{ width: POSTIT_CARD_WIDTH }}
    >
      {/* The copy target and the footer actions are separate buttons. */}
      <button
        type="button"
        data-history-card
        aria-label={`메모 ${title} 복사`}
        className="absolute inset-0 rounded-[inherit]"
        onClick={(event) => {
          if (event.detail <= 1) onCopy(item);
        }}
      />

      <div className="clip-text-heading flex items-center justify-between gap-2">
        {index !== undefined && index < 9 ? <Kbd aria-hidden="true">{index + 1}</Kbd> : <span />}
        {item.isPinned && <Icon name="pin-fill" size={17} className="shrink-0 text-accent" />}
      </div>
      <h3 className="clip-title truncate text-headline text-label">{title}</h3>
      <p className="clip-text-body flex-1 overflow-hidden whitespace-pre-line break-keep text-body text-label-2 [overflow-wrap:anywhere]">
        {body.slice(0, 180)}
      </p>

      {/* Footer: meta at rest, actions on hover / keyboard focus */}
      <div className="relative mt-1 h-7 shrink-0">
        <div className="absolute inset-0 flex items-center justify-between text-caption text-label-3 transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0">
          <span className="flex items-center gap-1.5">
            {formatTime(item.copiedAt)}
            {item.updatedAt && <span title={`편집됨: ${item.updatedAt}`}>편집됨</span>}
          </span>
          {item.metadata && <span className="tabular-nums">{item.metadata.characterCount}자</span>}
        </div>

        <div className="absolute -inset-x-1 inset-y-0 flex items-center justify-between opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
          {!item.protected && onTranslate && (
            <IconButton
              icon="translate"
              label="번역"
              size="sm"
              className="hover:text-accent-fg"
              onClick={() => onTranslate(item)}
            />
          )}
          {!item.protected && onPolish && (
            <IconButton
              icon="sparkles"
              label="다듬기"
              size="sm"
              className="hover:text-purple-fg"
              onClick={() => onPolish(item)}
            />
          )}
          {!item.protected && onEdit && (
            <Button
              size="sm"
              icon="square-pencil"
              className="gap-1 px-1.5 text-accent-fg"
              onClick={(event) => {
                if (event.detail <= 1) onEdit(item);
              }}
            >
              편집
            </Button>
          )}
          {showPasteButton && onPaste && (
            <IconButton icon="clipboard" label="붙여넣기" size="sm" onClick={() => onPaste(item)} />
          )}
          <IconButton
            icon={item.isPinned ? "pin-fill" : "pin"}
            label={item.isPinned ? "고정 해제" : "고정"}
            size="sm"
            className={item.isPinned ? "text-accent hover:text-accent" : ""}
            onClick={() => onTogglePin(item.id)}
          />
          <IconButton icon="trash" label="삭제" size="sm" danger onClick={() => onDelete(item.id)} />
        </div>
      </div>
    </div>
  );
});
