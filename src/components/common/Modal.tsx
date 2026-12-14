import { useLayoutEffect, useRef } from "react";
import { IconButton } from "./IconButton";

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
  showCloseButton?: boolean;
}

const focusable = [
  "button", "input:not([type=hidden])", "textarea", "select", "a[href]", "[tabindex]",
].map((selector) => selector + ":not(:disabled):not([tabindex='-1']):not([hidden])").join(",");

/** Sheet-style dialog: dimmed backdrop, centered glass sheet. */
export function Modal({
  isOpen,
  onClose,
  title,
  children,
  showCloseButton = true,
}: ModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!isOpen || !dialog) return;
    const opener = document.activeElement;
    // Older WebKit versions lack showModal. Keep keyboard handling in both cases.
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    (dialog.querySelector<HTMLElement>(focusable) ?? dialog).focus();

    return () => {
      dialog.close?.();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Tab") {
      // Recompute the endpoints as form validation can disable the last button.
      const controls = event.currentTarget.querySelectorAll<HTMLElement>(focusable);
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || !last) {
        event.preventDefault();
      } else if (event.target === event.currentTarget || event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-label={title}
      className="modal-layer animate-fade-in rounded-panel bg-black/25 p-4 backdrop-blur-[3px]"
      onKeyDown={handleKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="sheet animate-pop-in relative max-h-full w-full max-w-[400px] overflow-y-auto">
        {(title || showCloseButton) && (
          <div className="flex items-center justify-between gap-3 px-5 pt-4">
            {title ? <h2 className="text-title text-label">{title}</h2> : <span />}
            {showCloseButton && <IconButton icon="xmark" label="닫기" size="sm" onClick={onClose} />}
          </div>
        )}

        <div className="px-5 pb-5 pt-3">{children}</div>
      </div>
    </dialog>
  );
}
