import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CONFIG, type AppConfig } from '../config';

const SITEVERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';
const VERIFY_TIMEOUT_MS = 5000;
const FAILED_MESSAGE =
  'reCAPTCHA verification failed. Please reload the page and try again.';

/** Must match the action topcoder-website passes to grecaptcha.execute for Topcoder forms. */
export const FORM_SUBMISSION_RECAPTCHA_ACTION = 'topcoder_form';

interface SiteverifyResponse {
  success?: boolean;
  score?: number | string;
  action?: string;
  hostname?: string;
  'error-codes'?: string[];
}

/**
 * Verifies Google reCAPTCHA tokens sent with anonymous form submissions.
 *
 * Works with v3 keys (action and score are checked) and v2 invisible keys (siteverify returns no
 * action or score, so only `success` and the hostname allowlist apply). The shared topcoder.com
 * key is currently a v2 key, so set RECAPTCHA_ALLOWED_HOSTNAMES in deployed environments.
 *
 * Verification is on when RECAPTCHA_SECRET is set. Without it every token is accepted and a
 * warning is logged once, so local and test environments work without Google.
 */
@Injectable()
export class RecaptchaService {
  private readonly logger = new Logger(RecaptchaService.name);
  private warnedDisabled = false;

  /** @param config Validated settings holding the optional secret, minimum score and hostnames. */
  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  /**
   * Checks the reCAPTCHA token for one anonymous submission.
   * @param token Token from grecaptcha.execute in the browser.
   * @param expectedAction Action the browser passed to grecaptcha.execute.
   * @returns Nothing when the token is valid or verification is not configured.
   * @throws BadRequestException when the token is missing, invalid, for another action or
   * hostname, or scored below the minimum. ServiceUnavailableException when Google cannot be reached.
   */
  async verify(
    token: string | undefined,
    expectedAction: string,
  ): Promise<void> {
    const secret = this.config.recaptcha.secret;
    if (!secret) {
      if (!this.warnedDisabled) {
        this.warnedDisabled = true;
        this.logger.warn(
          'RECAPTCHA_SECRET is not configured. reCAPTCHA verification is disabled.',
        );
      }
      return;
    }
    const value = token?.trim();
    if (!value) throw new BadRequestException(FAILED_MESSAGE);

    let result: SiteverifyResponse;
    try {
      const response = await fetch(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret, response: value }).toString(),
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
      if (!response.ok)
        throw new Error(`siteverify returned HTTP ${response.status}`);
      result = ((await response.json()) ?? {}) as SiteverifyResponse;
    } catch (error) {
      this.logger.error(
        `reCAPTCHA siteverify request failed: ${(error as Error)?.message}`,
      );
      throw new ServiceUnavailableException(
        'Unable to verify reCAPTCHA right now. Please try again shortly.',
      );
    }

    const reason = this.rejectionReason(result, expectedAction);
    if (reason) {
      this.logger.warn(
        `Rejected reCAPTCHA token for ${expectedAction}: ${reason}`,
      );
      throw new BadRequestException(FAILED_MESSAGE);
    }
  }

  /**
   * Explains why a siteverify result is not acceptable.
   * @param result Parsed siteverify body. @param expectedAction Action the form used.
   * @returns A log-safe reason, or undefined when the token is accepted.
   */
  private rejectionReason(
    result: SiteverifyResponse,
    expectedAction: string,
  ): string | undefined {
    if (result.success !== true) {
      const codes = (result['error-codes'] ?? []).join(',');
      return `invalid token (${codes || 'no error code'})`;
    }
    // v3 keys return action and score; v2 (invisible) keys return neither.
    if (result.action !== undefined && result.action !== expectedAction)
      return `action "${result.action}" does not match "${expectedAction}"`;
    const { minScore, allowedHostnames } = this.config.recaptcha;
    if (result.score !== undefined && !(Number(result.score) >= minScore))
      return `score ${result.score} is below ${minScore}`;
    const hostname = (result.hostname ?? '').toLowerCase();
    if (allowedHostnames.length && !allowedHostnames.includes(hostname))
      return `hostname "${result.hostname}" is not allowed`;
    return undefined;
  }
}
