'use client';

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { attemptChunkReload, isChunkLoadError } from '@/lib/chunk-error';

interface ErrorFallbackProps {
  error: Error & { digest?: string };
  reset?: () => void;
  isGlobal?: boolean;
}

export default function ErrorFallback({ error, reset, isGlobal = false }: ErrorFallbackProps) {
  const isChunkError = isChunkLoadError(error);
  const [isReloading, setIsReloading] = useState(isChunkError);

  useEffect(() => {
    if (isChunkError) {
      const reloaded = attemptChunkReload();
      if (!reloaded) {
        setIsReloading(false);
      }
      return;
    }

    if (process.env.NODE_ENV !== 'production') {
      console.error(error);
    }
  }, [error, isChunkError]);

  const handleReload = () => {
    setIsReloading(true);
    window.location.reload();
  };

  return (
    <div
      role="alert"
      className="min-h-screen flex items-center justify-center px-4 py-12 bg-[#0F1412] text-[#ECE6DA]"
    >
      <div className="w-full max-w-md rounded-2xl border border-[#2A3631] bg-[#161D1A] p-7 shadow-2xl text-center space-y-5">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-[#C8A04A]/40 bg-[#153A2C] text-[#DBB763] text-xl font-semibold">
          ♠
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-semibold tracking-tight text-[#FAF6EE]">
            {isReloading
              ? 'Refreshing the table…'
              : isChunkError
                ? 'Connection hiccup'
                : 'Something went wrong'}
          </h1>
          <p className="text-sm leading-relaxed text-[#A6A095]">
            {isReloading
              ? 'Loading the latest game assets. This only takes a moment.'
              : isChunkError
                ? 'A page asset took too long to load or a newer version is available. Reloading should get you right back in.'
                : 'An unexpected error interrupted this view. Please reload the page or try again.'}
          </p>
        </div>

        {!isReloading && (
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleReload}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-[#C8A04A] px-5 py-2.5 text-sm font-semibold text-[#0F1412] transition-colors hover:bg-[#DBB763] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E8CC88]"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Reload Page</span>
            </button>

            {reset && !isChunkError && (
              <button
                type="button"
                onClick={reset}
                className="w-full sm:w-auto inline-flex items-center justify-center rounded-xl border border-[#2A3631] bg-[#1E2723] px-5 py-2.5 text-sm font-semibold text-[#FAF6EE] transition-colors hover:bg-[#25312C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E8CC88]"
              >
                Try Again
              </button>
            )}

            {isGlobal && (
              <button
                type="button"
                onClick={() => window.location.assign('/')}
                className="w-full sm:w-auto inline-flex items-center justify-center rounded-xl border border-[#2A3631] bg-[#1E2723] px-5 py-2.5 text-sm font-semibold text-[#FAF6EE] transition-colors hover:bg-[#25312C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E8CC88]"
              >
                Back to Home
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
