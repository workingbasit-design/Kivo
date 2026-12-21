/** Resolve hook: stub @/lib/prisma + @/lib/auth with sec-architect-stub.mjs. */
const stubUrl = new URL('./sec-architect-stub.mjs', import.meta.url).href;
const STUBBED = new Set(['@/lib/prisma', '@/lib/auth', 'next/navigation']);

export async function resolve(specifier, context, nextResolve) {
  if (
    STUBBED.has(specifier) ||
    specifier === './prisma.ts' ||
    specifier.endsWith('/lib/prisma.ts')
  ) {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
