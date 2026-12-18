'use client';

import React, { useEffect } from 'react';
import { AlertTriangle, RotateCcw } from '@/components/icons';

import { Button } from '@/components/kit';

/**
 * Root error boundary (2026-12-18 architect). Catches render errors
 * outside the signed-in (app) segment - marketing, auth, public booking -
 * which previously fell through to Next.js's generic error page. Bilingual
 * EN/FR since no locale context is guaranteed at the root; token classes
 * only, mirroring src/app/(app)/error.tsx.
 */
export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[everyjob] root segment error:', error.digest ?? '(no digest)', error.message);
  }, [error]);

  return (
    <div className="min-h-[60vh] flex items-center justify-center px-6">
      <div className="max-w-md w-full text-center bg-surface border border-line rounded-3xl p-8 md:p-10 shadow-sm">
        <div className="w-12 h-12 rounded-2xl bg-warn-bg text-warn-text flex items-center justify-center mx-auto mb-5">
          <AlertTriangle size={22} />
        </div>
        <h1 className="text-xl font-bold text-ink mb-2">Something went wrong</h1>
        <p className="text-sm text-ink-2 leading-relaxed mb-2">
          This page couldn&apos;t load. Your data is safe - try again, and if it
          keeps happening, contact support with the code below.
        </p>
        <p className="text-sm text-ink-2 leading-relaxed mb-6" lang="fr">
          Une erreur s&apos;est produite. Cette page n&apos;a pas pu se charger.
          Vos données sont en sécurité - réessayez, et si le problème persiste,
          contactez le soutien avec le code ci-dessous.
        </p>
        <Button
          type="button"
          onClick={reset}
          variant="primary"
          className="rounded-full px-8"
        >
          <RotateCcw size={15} /> Try again · Réessayer
        </Button>
        {error.digest && (
          <p className="mt-5 text-[11px] font-mono text-ink-2">Error code · Code d&apos;erreur : {error.digest}</p>
        )}
      </div>
    </div>
  );
}
