import { useEffect, useId, useRef, useState } from "react";
import { Button, Icon } from "@/components/common";
import type { GlossaryEntry } from "@/types";

interface GlossaryEditorProps {
  entry?: GlossaryEntry;
  onSave: (data: {
    keyword: string;
    description: string;
  }) => Promise<void>;
  onCancel: () => void;
  isLoading?: boolean;
}

interface EditorError {
  field?: "keyword" | "description";
  message: string;
}

export function GlossaryEditor({
  entry,
  onSave,
  onCancel,
  isLoading,
}: GlossaryEditorProps) {
  const [keyword, setKeyword] = useState(entry?.keyword ?? "");
  const [description, setDescription] = useState(entry?.description ?? "");
  const [error, setError] = useState<EditorError | null>(null);
  const keywordId = useId();
  const descriptionId = useId();
  const errorId = useId();
  const keywordRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);

  // Count the same Unicode code points as Rust, including supplementary characters.
  const keywordLength = Array.from(keyword.trim()).length;
  const descriptionLength = Array.from(description.trim()).length;
  const limitError: EditorError | null = keywordLength > 100
    ? { field: "keyword", message: "용어는 100자까지 입력할 수 있습니다." }
    : descriptionLength > 500
      ? { field: "description", message: "설명은 500자까지 입력할 수 있습니다." }
      : null;
  const issue = limitError ?? error;

  useEffect(() => {
    if (isLoading) return;
    if (error?.field === "keyword") keywordRef.current?.focus();
    if (error?.field === "description") descriptionRef.current?.focus();
  }, [error, isLoading]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isLoading || limitError) return;

    if (!keyword.trim()) {
      setError({ field: "keyword", message: "용어를 입력해 주세요." });
      return;
    }
    if (!description.trim()) {
      setError({ field: "description", message: "설명을 입력해 주세요." });
      return;
    }

    setError(null);
    try {
      await onSave({ keyword: keyword.trim(), description: description.trim() });
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      if (code === "DUPLICATE_KEYWORD") {
        setError({ field: "keyword", message: "이미 등록된 용어입니다. 다른 이름을 입력해 주세요." });
      } else {
        setError({ message: "저장에 실패했습니다. 잠시 후 다시 시도해 주세요." });
      }
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3.5">
      {issue && (
        <div
          id={errorId}
          role="alert"
          className="flex items-start gap-2 rounded-control bg-red/10 px-3 py-2 text-sub text-red-fg"
        >
          <Icon name="warning" size={14} className="mt-px shrink-0" />
          <p>{issue.message}</p>
        </div>
      )}

      <div>
        <label htmlFor={keywordId} className="mb-1.5 block text-sub font-medium text-label">
          용어
        </label>
        <input
          id={keywordId}
          ref={keywordRef}
          type="text"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value);
            setError(null);
          }}
          aria-invalid={issue?.field === "keyword"}
          aria-describedby={issue?.field === "keyword" ? errorId : undefined}
          placeholder="예: RFC, Lunit, API"
          className="field"
          disabled={isLoading}
        />
      </div>

      <div>
        <label htmlFor={descriptionId} className="mb-1.5 block text-sub font-medium text-label">
          설명 <span className="font-normal text-label-3">(번역 시 참고)</span>
        </label>
        <textarea
          id={descriptionId}
          ref={descriptionRef}
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
            if (error?.field !== "keyword") setError(null);
          }}
          aria-invalid={issue?.field === "description"}
          aria-describedby={issue?.field === "description" ? errorId : undefined}
          placeholder="예: 회사명, 영어는 Lunit, 한국어는 루닛"
          rows={3}
          className="field resize-none"
          disabled={isLoading}
        />
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button onClick={onCancel}>취소</Button>
        <Button type="submit" variant="primary" tone="purple" loading={isLoading} disabled={!!limitError}>
          {entry ? "수정" : "추가"}
        </Button>
      </div>
    </form>
  );
}
