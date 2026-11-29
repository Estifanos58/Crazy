'use client';

import './globals.css';
import ErrorFallback from '@/components/ErrorFallback';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body className="bg-[#0F1412] text-[#ECE6DA] antialiased min-h-screen">
        <ErrorFallback error={error} reset={reset} isGlobal />
      </body>
    </html>
  );
}
