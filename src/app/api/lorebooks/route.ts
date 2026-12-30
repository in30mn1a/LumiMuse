import { NextRequest, NextResponse } from 'next/server';
import { createLorebook, listLorebooksWithCounts } from '@/lib/lorebooks';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, lorebookCreateSchema } from '@/lib/schemas';

/** GET /api/lorebooks — 列出所有世界书（含条目数和已绑定角色） */
export async function GET() {
  try {
    const lorebooks = listLorebooksWithCounts();
    return NextResponse.json({ lorebooks });
  } catch (err) {
    console.error('[api/lorebooks] GET failed', err);
    return NextResponse.json({ error: 'Failed to list lorebooks' }, { status: 500 });
  }
}

/** POST /api/lorebooks — 新建世界书 */
export async function POST(request: NextRequest) {
  const json = await readJsonObject(request);
  if (!json.ok) return json.response;
  const parsed = lorebookCreateSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  try {
    const lorebook = createLorebook(parsed.data);
    return NextResponse.json(lorebook, { status: 201 });
  } catch (err) {
    console.error('[api/lorebooks] POST failed', err);
    return NextResponse.json({ error: 'Failed to create lorebook' }, { status: 500 });
  }
}
