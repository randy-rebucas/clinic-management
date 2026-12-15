import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET } from '@/app/api/health/route';
import { NextRequest } from 'next/server';

// Mock dependencies
vi.mock('@/lib/data/install-reset', () => ({
  pingDatabase: vi.fn().mockResolvedValue(undefined),
}));

// Anonymous callers: no session, so only the minimal response is returned.
vi.mock('@/app/lib/dal', () => ({
  verifySession: vi.fn().mockResolvedValue(null),
}));

const CRON_SECRET = 'test-cron-secret';
const monitoringRequest = () =>
  new NextRequest('http://localhost:3000/api/health', {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
  });

describe('Health Check API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = 'postgres://localhost:5432/test';
    process.env.SESSION_SECRET = 'test-secret';
    process.env.CRON_SECRET = CRON_SECRET;
  });

  it('should return only a minimal status to anonymous callers', async () => {
    const request = new NextRequest('http://localhost:3000/api/health');
    const response = await GET(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.status).toBe('healthy');
    expect(data).toHaveProperty('timestamp');
    expect(data).not.toHaveProperty('checks');
  });

  it('should return healthy status with checks to monitoring (cron bearer)', async () => {
    const response = await GET(monitoringRequest());
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.status).toBe('healthy');
    expect(data).toHaveProperty('timestamp');
    expect(data).toHaveProperty('checks');
    expect(data.checks.database.connected).toBe(true);
  });

  it('should return unhealthy status when database connection fails', async () => {
    const { pingDatabase } = await import('@/lib/data/install-reset');
    vi.mocked(pingDatabase).mockRejectedValueOnce(new Error('Connection failed'));

    const response = await GET(monitoringRequest());
    const data = await response.json();

    expect(response.status).toBe(503);
    expect(data.status).toBe('unhealthy');
  });
});

