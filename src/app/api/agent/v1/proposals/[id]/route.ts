/**
 * GET /api/agent/v1/proposals/[id]?token=
 *
 * Check a proposal's status. The token returned at creation is required -
 * unknown ids and wrong tokens both return 404 so proposals can't be
 * enumerated. Lazily marks pending proposals as expired past their
 * expiry (the purge cron cleans them up).
 */
import { NextResponse } from 'next/server';
import { createHash, timingSafeEqual } from 'node:crypto';
import { unsafeUnscoped } from '@/lib/tenant-guard';
import { rateLimitDurable } from '@/lib/rate-limit-durable';
import { publicClientIp } from '@/lib/directory';
import {
  AGENT_PROTOCOL_VERSION,
  AGENT_STATUS_LIMIT,
  PROPOSAL_STATUS,
  isProposalExpired,
} from '@/lib/agent-protocol';

/** Constant-time token compare (hash first so lengths never leak/throw). */
function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  // 2026-12-15 deep test (leg A LOW-2): this public endpoint had no
  // rate limit and a non-constant-time token compare, unlike every
  // sibling agent route.
  const ip = await publicClientIp();
  const rl = await rateLimitDurable(`agent-proposal-status:${ip}`, AGENT_STATUS_LIMIT);
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests. Please slow down and try again later.' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) } }
    );
  }
  const { id } = await params;
  const token = new URL(req.url).searchParams.get('token') ?? '';

  const proposal = await unsafeUnscoped('agent:proposal:status', (db) =>
    db.agentProposal.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        agentName: true,
        service: true,
        expiresAt: true,
        decidedAt: true,
        quoteRequestId: true,
        confirmToken: true,
        business: { select: { name: true, bookingPage: { select: { slug: true } } } },
      },
    })
  );
  if (!proposal || !tokenMatches(token, proposal.confirmToken)) {
    return NextResponse.json({ error: 'Proposal not found.' }, { status: 404 });
  }

  let status = proposal.status;
  if (status === PROPOSAL_STATUS.PENDING && isProposalExpired(proposal.expiresAt)) {
    status = PROPOSAL_STATUS.EXPIRED;
    await unsafeUnscoped('agent:proposal:markExpired', (db) =>
      db.agentProposal.update({
        where: { id: proposal.id },
        data: { status: PROPOSAL_STATUS.EXPIRED, decidedAt: new Date() },
      })
    );
  }

  return NextResponse.json({
    protocol: 'everyjob-agent',
    version: AGENT_PROTOCOL_VERSION,
    proposal: {
      id: proposal.id,
      status,
      agentName: proposal.agentName,
      businessName: proposal.business.name,
      businessSlug: proposal.business.bookingPage?.slug ?? null,
      service: proposal.service,
      expiresAt: proposal.expiresAt.toISOString(),
      decidedAt: proposal.decidedAt?.toISOString() ?? null,
      quoteRequestId: proposal.quoteRequestId,
    },
  });
}
