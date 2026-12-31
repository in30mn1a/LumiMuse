import { NextRequest, NextResponse } from 'next/server';
import { importSillyTavernPreset } from '@/lib/prompt-preset-import';
import { promptPresetImportSchema } from '@/lib/schemas';
import { LARGE_JSON_MAX_BYTES, parseJsonBody } from '@/lib/request-json';

/** POST /api/prompt-presets/import — 上传酒馆 preset JSON 一键导入 */
export async function POST(request: NextRequest) {
  // schema 允许 8 MiB 的 json 字符串，序列化转义后请求体更大；放宽到 11 MiB（低于 proxy 11 MiB 缓冲上限）。
  const parsed = await parseJsonBody(request, promptPresetImportSchema, { maxBytes: LARGE_JSON_MAX_BYTES });
  if (!parsed.ok) return parsed.response;
  const { name, json } = parsed.data;
  try {
    const report = importSillyTavernPreset(json, { presetName: name });
    return NextResponse.json(report, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[api/prompt-presets/import] 失败', err);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
