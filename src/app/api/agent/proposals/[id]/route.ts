import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { parseJsonBody } from '@/lib/request-json';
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
  const parsed = await parseJsonBody(request, proposalDecisionSchema);
  if (!parsed.ok) return parsed.response;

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
