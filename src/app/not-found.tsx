import Link from 'next/link';
import { FileQuestion } from '@/components/icons';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';

/**
 * Root 404 for unknown URLs. The proxy passes unknown paths through
 * (isKnownRoutePath in @/lib/public-paths) so a typo'd or dead link
 * lands here instead of bouncing anonymous visitors to /login
 * (known since 2026-12-16). Known app routes still redirect to login.
 */
export default async function NotFound() {
  const locale = await getLocale();
  return (
    <main className="mx-auto max-w-lg px-4 py-16">
      <div className="rounded-3xl border border-line bg-surface p-8 text-center shadow-kit-pop">
        <FileQuestion size={36} className="mx-auto mb-3 text-ink-2" aria-hidden />
        <h1 className="text-lg font-bold text-ink">
          {t(locale, 'errors.pageNotFound.title')}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-2">
          {t(locale, 'errors.pageNotFound.body')}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <Link
            href="/"
            className="inline-flex items-center justify-center rounded-full bg-asphalt px-6 py-2.5 text-[15px] font-medium text-hero-ink transition hover:bg-hero-2 active:scale-95"
          >
            {t(locale, 'errors.backHome')}
          </Link>
          <Link
            href="/login"
            className="inline-flex items-center justify-center rounded-full border border-line bg-surface px-6 py-2.5 text-[15px] font-medium text-ink transition active:scale-95"
          >
            {t(locale, 'errors.signIn')}
          </Link>
        </div>
      </div>
    </main>
  );
}
