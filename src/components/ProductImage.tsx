import { useState } from 'react';
import { Package } from 'lucide-react';

/**
 * Shared product image with clean broken/empty fallback.
 * Replaces broken browser icons / clipped alt text with a dark styled
 * placeholder + Package icon so badges never overlap broken imagery.
 */
export function ProductImage({
  src,
  alt,
  className = '',
}: {
  src?: string;
  alt: string;
  className?: string;
}) {
  const [error, setError] = useState(false);
  if (!src || error) {
    return (
      <div
        className={`flex items-center justify-center bg-zinc-900 border border-white/10 ${className}`}
        aria-label={alt}
        role="img"
      >
        <Package size={18} className="text-platinum/40" />
      </div>
    );
  }
  return <img src={src} alt={alt} className={className} onError={() => setError(true)} loading="lazy" />;
}
