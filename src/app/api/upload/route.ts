import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { writeFile, mkdir } from 'fs/promises';
import path from 'path';
import { detectImageFormat } from '@/lib/image-format';

// 只允许安全的光栅图片格式，明确拒绝 svg（可含脚本）
const ALLOWED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const ALLOWED_MIME_PREFIXES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_AVATAR_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export async function POST(req: NextRequest) {
  const contentLength = Number(req.headers.get('content-length') || '0');
  if (contentLength > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: '文件过大（最大 10MB）' }, { status: 413 });
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json({ error: '无效的 multipart 表单数据' }, { status: 400 });
  }
  const file = formData.get('avatar') as File | null;
  const purpose = formData.get('purpose') === 'attachment' ? 'attachment' : 'avatar';

  if (!file) {
    return NextResponse.json({ error: '未收到文件' }, { status: 400 });
  }

  // MIME 类型白名单校验
  if (!ALLOWED_MIME_PREFIXES.some(prefix => file.type === prefix)) {
    return NextResponse.json({ error: '只支持 PNG、JPG、WEBP、GIF 格式' }, { status: 400 });
  }

  // 扩展名白名单校验（防止 MIME 伪造）
  const rawExt = (file.name.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(rawExt)) {
    return NextResponse.json({ error: '不支持的文件扩展名' }, { status: 400 });
  }

  const maxSize = purpose === 'attachment' ? MAX_UPLOAD_BYTES : MAX_AVATAR_UPLOAD_BYTES;
  if (file.size > maxSize) {
    return NextResponse.json({ error: `文件过大（最大 ${purpose === 'attachment' ? '10MB' : '2MB'}）` }, { status: 400 });
  }

  const bytes = await file.arrayBuffer();
  const buffer = Buffer.from(bytes);

  // 魔术字节校验：MIME 和扩展名都可被客户端伪造，必须看真实字节。
  // 同时把扩展名等价类（jpg/jpeg）规范化后再核对，避免 .png 文件其实是 jpeg。
  const detected = detectImageFormat(buffer, 'upload');
  if (!detected) {
    return NextResponse.json({ error: 'Invalid file type' }, { status: 400 });
  }
  const normalizedExt = rawExt === 'jpg' ? 'jpeg' : rawExt;
  if (detected !== normalizedExt) {
    return NextResponse.json({ error: 'Invalid file type' }, { status: 400 });
  }

  const filename = `${crypto.randomUUID()}.${rawExt}`;
  const targetDir = purpose === 'attachment' ? 'attachments' : 'avatars';
  const avatarsDir = path.join(process.cwd(), 'public', targetDir);
  const attachmentsDir = avatarsDir;
  const filepath = path.join(attachmentsDir, filename);

  // 确保目录存在（Volume 挂载后目录可能为空）
  await mkdir(attachmentsDir, { recursive: true });

  await writeFile(filepath, buffer);

  return NextResponse.json({ url: `/api/files/${targetDir}/${filename}` });
}
