import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { formatZodFieldErrors } from '@/lib/schemas';
import { readJsonObject } from '@/lib/request-json';
import { decideProposal, proposalDecisionSchema } from '@/lib/agent/proposal-apply';
import { getProposalView } from '@/lib/agent/proposals';
import { isAgentRunActive } from '@/lib/agent/runs';

type RouteContext = { params: Promise<{ id: string }> };

function parseProposalId(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 提案和全部项（含修改前后与当前状态）。 */
export async function GET(_request: NextRequest, { params }: RouteContext) {
  const id = parseProposalId((await params).id);
  const view = id === null ? null : getProposalView(getDb(), id);
  if (!view) return NextResponse.json({ error: 'Proposal not found' }, { status: 404 });
  return NextResponse.json(view);
}

/** 主人的决定：`apply` 批准勾选的项，其余 pending 项记为拒绝；`undo` 撤销一个已生效的项。 */
export async function POST(request: NextRequest, { params }: RouteContext) {
  const id = parseProposalId((await params).id);
  if (id === null) return NextResponse.json({ error: 'Proposal not found' }, { status: 404 });
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = proposalDecisionSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const outcome = decideProposal(getDb(), id, parsed.data, {
    now: new Date().toISOString(),
    isSessionActive: isAgentRunActive,
  });
  if (!outcome.ok) {
    return NextResponse.json(
      outcome.code ? { error: outcome.error, code: outcome.code } : { error: outcome.error },
      { status: outcome.status },
    );
  }
  return NextResponse.json(outcome.view);
}
