import { useEffect, useRef, useState } from "react";
import { fittedStillBox } from "../lib/fittedStill";
import { trafficStillSrc } from "../lib/traffic";
import { isPiWebBuild } from "../lib/webUnlock";

type Props = {
  imageUrl: string;
  stamp: number;
  alt?: string;
  onError?: () => void;
};

/** Picture sized to the panel it sits in, at the picture's own aspect. */
export function TrafficStill({ imageUrl, stamp, alt = "", onError }: Props) {
  const src = trafficStillSrc(imageUrl, stamp, isPiWebBuild());
  const proxied = src.startsWith("/proxy/");
  const fitRef = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState({ width: 0, height: 0 });
  const [aspect, setAspect] = useState(4 / 3);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const blobRef = useRef<string | null>(null);
  const shownFor = useRef<string | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!proxied) return;
    const ctrl = new AbortController();
    let cancelled = false;
    let created = "";
    if (shownFor.current !== imageUrl && blobRef.current) {
      URL.revokeObjectURL(blobRef.current);
      blobRef.current = null;
      setBlobUrl(null);
    }
    void fetch(src, { cache: "no-store", signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        if (cancelled) return;
        created = URL.createObjectURL(blob);
        const previous = blobRef.current;
        blobRef.current = created;
        shownFor.current = imageUrl;
        setBlobUrl(created);
        if (previous) URL.revokeObjectURL(previous);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (shownFor.current !== imageUrl) onErrorRef.current?.();
      });
    return () => {
      cancelled = true;
      ctrl.abort();
      if (created && blobRef.current !== created) URL.revokeObjectURL(created);
    };
  }, [imageUrl, proxied, src]);

  useEffect(() => {
    return () => {
      if (blobRef.current) URL.revokeObjectURL(blobRef.current);
    };
  }, []);

  useEffect(() => {
    const el = fitRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const width = rect.width;
      const height = rect.height;
      setPanel((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const display = proxied ? blobUrl : src;
  const box = fittedStillBox(panel.width, panel.height, aspect);

  return (
    <div className="traffic-video-fit" ref={fitRef}>
      {display ? (
        <img
          key={display}
          src={display}
          alt={alt}
          style={box.width > 0 ? { width: box.width, height: box.height } : undefined}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              const next = img.naturalWidth / img.naturalHeight;
              setAspect((prev) => (Math.abs(prev - next) < 0.001 ? prev : next));
            }
          }}
          onError={onError}
        />
      ) : null}
    </div>
  );
}
