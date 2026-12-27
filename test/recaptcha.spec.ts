import 'reflect-metadata';
import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config';
import { RecaptchaService } from '../src/integrations/recaptcha.service';
import { testSecret } from './fixtures';

const baseEnv = {
  DATABASE_URL: 'postgresql://localhost/forms',
  AUTH_SECRET: testSecret,
  VALID_ISSUERS: 'https://forms.test',
};

/** Builds a verifier from extra environment settings. */
function verifier(env: Record<string, string> = {}): RecaptchaService {
  return new RecaptchaService(readConfig({ ...baseEnv, ...env }));
}

/** Stubs the siteverify response body. */
function siteverify(body: unknown, status = 200) {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const configured = {
  RECAPTCHA_SECRET: 'server-secret',
  RECAPTCHA_ALLOWED_HOSTNAMES: 'www.topcoder.com, Topcoder.com',
};

describe('RecaptchaService', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts every submission when no secret is configured', async () => {
    const fetchMock = siteverify({ success: false });
    await expect(
      verifier().verify(undefined, 'topcoder_form'),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a missing token once a secret is configured', async () => {
    const fetchMock = siteverify({ success: true });
    await expect(
      verifier(configured).verify('  ', 'topcoder_form'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the secret and token to siteverify and accepts a v2 response', async () => {
    const fetchMock = siteverify({ success: true, hostname: 'topcoder.com' });
    await verifier(configured).verify('token-1', 'topcoder_form');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://www.google.com/recaptcha/api/siteverify');
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      secret: 'server-secret',
      response: 'token-1',
    });
  });

  it('accepts a v3 response with the expected action and a passing score', async () => {
    siteverify({
      success: true,
      action: 'topcoder_form',
      score: 0.9,
      hostname: 'www.topcoder.com',
    });
    await expect(
      verifier(configured).verify('t', 'topcoder_form'),
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      'an invalid token',
      { success: false, 'error-codes': ['invalid-input-response'] },
    ],
    [
      'another action',
      {
        success: true,
        action: 'login',
        score: 0.9,
        hostname: 'www.topcoder.com',
      },
    ],
    [
      'a low score',
      {
        success: true,
        action: 'topcoder_form',
        score: 0.2,
        hostname: 'www.topcoder.com',
      },
    ],
    ['another hostname', { success: true, hostname: 'evil.example' }],
  ])('rejects %s', async (_label, body) => {
    siteverify(body);
    await expect(
      verifier(configured).verify('t', 'topcoder_form'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('uses RECAPTCHA_MIN_SCORE when set', async () => {
    siteverify({ success: true, action: 'topcoder_form', score: 0.3 });
    await expect(
      verifier({ RECAPTCHA_SECRET: 's', RECAPTCHA_MIN_SCORE: '0.3' }).verify(
        't',
        'topcoder_form',
      ),
    ).resolves.toBeUndefined();
    expect(() => readConfig({ ...baseEnv, RECAPTCHA_MIN_SCORE: '2' })).toThrow(
      'RECAPTCHA_MIN_SCORE',
    );
  });

  it('reports Google being unreachable as 503', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(
      verifier(configured).verify('t', 'topcoder_form'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    siteverify({}, 500);
    await expect(
      verifier(configured).verify('t', 'topcoder_form'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
