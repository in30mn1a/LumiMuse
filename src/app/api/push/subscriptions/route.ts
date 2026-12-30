import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors } from '@/lib/schemas';
import {
  getVapidConfig,
  isValidPushEndpoint,
  listPushSubscriptions,
  removePushSubscription,
  upsertPushSubscription,
} from '@/lib/web-push';

const pushSubscribeSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048).refine(isValidPushEndpoint, 'must be a valid HTTPS push endpoint'),
  keys: z.object({
    p256dh: z.string().trim().min(1).max(512),
    auth: z.string().trim().min(1).max(256),
  }),
});

const pushUnsubscribeSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
});

export async function GET() {
  const db = getDb();
  const vapid = getVapidConfig();
  const subscriptions = listPushSubscriptions(db);
  return NextResponse.json({
    push_configured: Boolean(vapid),
    vapid_public_key: vapid?.publicKey ?? null,
    subscribed_count: subscriptions.length,
  });
}

export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = pushSubscribeSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const db = getDb();
  const userAgent = (request.headers.get('user-agent') || '').slice(0, 256);
  upsertPushSubscription(db, {
    endpoint: parsed.data.endpoint,
    p256dh: parsed.data.keys.p256dh,
    auth: parsed.data.keys.auth,
    userAgent,
  });

  return NextResponse.json({ ok: true }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = pushUnsubscribeSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const db = getDb();
  const removed = removePushSubscription(db, parsed.data.endpoint);
  return NextResponse.json({ ok: true, removed });
}
