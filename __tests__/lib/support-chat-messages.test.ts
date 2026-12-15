import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/data/chat', () => ({ chatUsers: vi.fn(async () => []), findMemberConversation: vi.fn() }));

const { serializeConversations, toChatMessage } = await import('@/app/api/messages/_lib/conversations');

const TENANT = '507f1f77bcf86cd799439011';
const ME = '507f1f77bcf86cd799439022';
const at = new Date('2026-10-30T08:00:00Z');

const message = (extra: Record<string, unknown>) =>
  ({ id: '507f1f77bcf86cd7994390a1', tenantId: TENANT, conversationId: 'c', senderId: null, fromSupport: null, supportAgentEmail: null, broadcastId: null, body: '', editedAt: null, deletedAt: null, createdAt: at, updatedAt: at, ...extra }) as any;

describe('support threads on the clinic side', () => {
  it('reads a support message as sent by "support"', () => {
    const m = toChatMessage(message({ fromSupport: true, body: 'Hello' }));
    expect(m.senderId).toBe('support');
    expect(m.body).toBe('Hello');
  });

  it('keeps the sender of a staff message', () => {
    expect(toChatMessage(message({ senderId: ME, body: 'Hi' })).senderId).toBe(ME);
  });

  it('hides the text of a deleted message', () => {
    expect(toChatMessage(message({ senderId: ME, body: 'Hi', deletedAt: at, editedAt: at }))).toMatchObject({ body: '', deleted: true, editedAt: null });
  });

  it('shows the thread as with MyClinicSoft Support, with support as the preview sender', async () => {
    const [summary] = await serializeConversations(TENANT, ME, [
      {
        id: '507f1f77bcf86cd7994390c1',
        tenantId: TENANT,
        kind: 'support',
        members: [{ userId: ME, unread: 1, position: 0 }],
        lastMessageBody: 'Happy to help',
        lastMessageSenderId: null,
        lastMessageCreatedAt: at,
        lastMessageAt: at,
      } as any,
    ]);
    expect(summary.other).toEqual({ id: 'support', name: 'MyClinicSoft Support', role: 'Support team' });
    expect(summary.lastMessage).toEqual({ body: 'Happy to help', senderId: 'support', createdAt: at.toISOString() });
    expect(summary.unread).toBe(1);
  });

  it('reads as empty to someone who cleared it after the last message', async () => {
    const [summary] = await serializeConversations(TENANT, ME, [
      {
        id: '507f1f77bcf86cd7994390c2',
        tenantId: TENANT,
        kind: null,
        members: [
          { userId: ME, unread: 0, position: 0, clearedAt: new Date(at.getTime() + 1000) },
          { userId: '507f1f77bcf86cd799439033', unread: 0, position: 1 },
        ],
        lastMessageBody: 'Hi',
        lastMessageSenderId: ME,
        lastMessageCreatedAt: at,
        lastMessageAt: at,
      } as any,
    ]);
    expect(summary).toMatchObject({ lastMessage: null, lastMessageAt: null, other: { name: 'Former staff member' } });
  });
});
