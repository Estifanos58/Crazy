import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import ErrorFallback from '@/components/ErrorFallback';
import { attemptChunkReload, isChunkLoadError } from '@/lib/chunk-error';

describe('chunk-error helpers', () => {
  it('detects ChunkLoadError and chunk timeout messages', () => {
    const chunkErr = new Error(
      'Loading chunk app/layout failed.\n(timeout: http://localhost:3000/_next/static/chunks/app/layout.js)',
    );
    expect(isChunkLoadError(chunkErr)).toBe(true);

    const namedErr = new Error('Network failure');
    namedErr.name = 'ChunkLoadError';
    expect(isChunkLoadError(namedErr)).toBe(true);

    expect(isChunkLoadError(new Error('Invalid card selection'))).toBe(false);
  });

  it('guards reload with a cooldown to prevent infinite reload loops', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const reload = vi.fn();

    expect(attemptChunkReload(mockStorage, reload, 100_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Within 15s cooldown: skipped
    expect(attemptChunkReload(mockStorage, reload, 105_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After 15s cooldown: allowed again
    expect(attemptChunkReload(mockStorage, reload, 120_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('ErrorFallback', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it('never exposes raw error messages or stack traces in the UI', () => {
    const err = new Error('Internal stack trace at app/layout.tsx:19:9');
    render(<ErrorFallback error={err} reset={vi.fn()} />);

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.queryByText(/app\/layout\.tsx/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Internal stack trace/i)).not.toBeInTheDocument();
  });

  it('shows a clean recovery UI when a chunk error occurs after cooldown', () => {
    // Simulate a recent reload so ErrorFallback stays mounted in fallback UI
    window.sessionStorage.setItem('crazy_chunk_reload_at', String(Date.now()));
    const chunkErr = new Error(
      'Loading chunk app/layout failed.\n(timeout: http://localhost:3000/_next/static/chunks/app/layout.js)',
    );
    render(<ErrorFallback error={chunkErr} />);

    expect(screen.getByText('Connection hiccup')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reload Page/i })).toBeInTheDocument();
    expect(screen.queryByText(/localhost:3000/i)).not.toBeInTheDocument();
  });
});
