/**
 * Kurze Erklärung beim Darüberfahren oder bei Tastatur-Fokus. Erscheint ausserhalb der Karte (Portal),
 * damit sie weder von der Karte noch vom Bildlauf der Spalte abgeschnitten wird.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const WIDTH = 280;

export function Tip({ lines, open: forced = false, className, children }: { lines: string[]; open?: boolean; className?: string; children: ReactNode }) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const [hover, setHover] = useState(false);
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const text = lines.filter(Boolean);
  const open = (hover || forced) && text.length > 0;

  useEffect(() => {
    if (!open || !anchor.current) return setPlace(null);
    const r = anchor.current.getBoundingClientRect();
    const width = Math.min(WIDTH, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    setPlace(r.bottom + 150 > window.innerHeight && r.top > 150 ? { left, bottom: window.innerHeight - r.top + 6 } : { left, top: r.bottom + 6 });
    const close = () => setHover(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("pointerdown", close, true);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("pointerdown", close, true);
    };
  }, [open]);

  return (
    <span
      ref={anchor}
      className={`tip-anchor${className ? ` ${className}` : ""}`}
      aria-describedby={open && place ? id : undefined}
      onMouseEnter={(e) => e.buttons === 0 && setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {children}
      {open && place &&
        createPortal(
          <div id={id} role="tooltip" className="tip" style={place}>
            {text.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}
