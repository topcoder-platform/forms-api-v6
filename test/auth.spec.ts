import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AuthGuard, type ActorRequest, type Permission } from '../src/auth';
import { readConfig } from '../src/config';
import { testSecret } from './fixtures';

const config = readConfig({
  DATABASE_URL: 'postgresql://localhost/forms',
  AUTH_SECRET: testSecret,
  JWT_ISSUER_POLICIES: JSON.stringify(
    [
      'https://api.topcoder-dev.com',
      'https://api.topcoder.com',
      'https://forms.test',
    ].map((issuer) => ({
      issuer,
      algorithm: 'HS256',
      allowMissingAudience: true,
      legacyHs256Until: new Date(Date.now() + 3_600_000).toISOString(),
    })),
  ),
  VALID_ISSUERS:
    'https://api.topcoder-dev.com,https://api.topcoder.com,https://forms.test',
});

/**
 * Signs Identity API-shaped claims and runs the actual guard without a database.
 * @param overrides Claim overrides, including undefined to omit a claim.
 * @param permission Route access level. @param secret Signing key for negative tests.
 * @param algorithm Signing algorithm for allowlist tests.
 * @returns Verified actor. @throws Authentication/authorization errors from the guard.
 */
async function authenticate(
  overrides: Record<string, unknown> = {},
  permission: Permission = 'report',
  secret = testSecret,
  algorithm = 'HS256',
) {
  const { SignJWT } = await import('jose');
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({
    emailVerified: true,
    userId: '12345',
    emailVerified: true,
    roles: ['Administrator'],
    iss: 'https://api.topcoder-dev.com',
    iat: now,
    exp: now + 300,
    ...overrides,
  })
    .setProtectedHeader({ alg: algorithm })
    .sign(new TextEncoder().encode(secret));
  const request = {
    headers: { authorization: `Bearer ${jwt}` },
  } as ActorRequest;
  const handler = () => undefined;
  Reflect.defineMetadata('forms.permission', permission, handler);
  const context = {
    getHandler: () => handler,
    getClass: () => AuthGuard,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  await new AuthGuard(config, new Reflector()).canActivate(context);
  return request.actor;
}

describe('Topcoder bearer authentication', () => {
  it.each(['https://api.topcoder-dev.com', 'https://api.topcoder.com'])(
    'accepts legacy administrator tokens issued by %s',
    async (iss) => {
      expect(await authenticate({ iss })).toEqual({
        subject: '12345',
        memberId: '12345',
        machine: false,
        roles: ['administrator'],
        scopes: [],
      });
    },
  );

  it('uses a numeric userId for legacy editor audit and member identity', async () => {
    expect(await authenticate({ userId: 12345 }, 'manage')).toMatchObject({
      subject: '12345',
      memberId: '12345',
    });
    expect(await authenticate({ roles: ['Member'] }, 'public')).toMatchObject({
      memberId: '12345',
      machine: false,
    });
  });

  it('still enforces human report permissions', async () => {
    await expect(authenticate({ roles: ['Member'] })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      authenticate({ roles: ['Forms Administrator'] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await authenticate({ roles: ['Forms Reporter'] })).toBeDefined();
  });

  it.each([
    { exp: 1 },
    { exp: undefined },
    { iat: undefined },
    { iss: 'https://untrusted.example' },
    { userId: undefined },
    { userId: '' },
    { userId: {} },
    { userId: 0 },
    { userId: '1'.repeat(21) },
    { sub: '', aud: 'forms-api' },
    { sub: 42, aud: 'forms-api' },
    { gty: 'client-credentials' },
    { isMachine: true },
  ])('rejects invalid or nonlegacy claims %#', async (claims) => {
    await expect(authenticate(claims)).rejects.toMatchObject({ status: 401 });
  });

  it('rejects invalid signatures even for the legacy profile', async () => {
    await expect(
      authenticate({}, 'report', `${testSecret}-wrong`),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('rejects other signing algorithms even for the legacy profile', async () => {
    await expect(
      authenticate({}, 'report', testSecret, 'HS384'),
    ).rejects.toMatchObject({ status: 401 });
  });

  it.each(['forms-api', 'browser-client-id', ['another-api', 'forms-api']])(
    'accepts trusted-issuer audience %j using the shared Topcoder policy',
    async (aud) => {
      expect(await authenticate({ sub: 'auth0|person', aud })).toMatchObject({
        subject: 'auth0|person',
      });
    },
  );

  it('rejects machine claims signed under the legacy audience-free human policy', async () => {
    const machine = {
      sub: 'client@clients',
      aud: 'forms-api',
      gty: 'client-credentials',
      userId: undefined,
      roles: undefined,
    };
    await expect(authenticate(machine)).rejects.toMatchObject({ status: 401 });
    await expect(
      authenticate({ ...machine, scope: 'read:forms-submissions' }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
