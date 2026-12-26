import { describe, expect, it } from 'vitest';
import { errorText } from './api.ts';

describe('errorText', () => {
  it("prefers ArtSCII's sentence", () => {
    expect(
      errorText({ status: 409, ok: false, body: { error: 'Copy the prompt again.' } }, 'x'),
    ).toBe('Copy the prompt again.');
  });

  it("uses Fastify's message, and explains its body-size refusal", () => {
    const fastify = (status: number) => ({
      status,
      ok: false,
      body: {
        statusCode: status,
        code: 'FST_X',
        error: 'Bad Request',
        message: 'Body is not JSON',
      },
    });
    expect(errorText(fastify(400), 'x')).toBe('Body is not JSON');
    expect(errorText(fastify(413), 'x')).toContain('OUTPUT_MAX_BYTES');
  });

  // What Fastify sends for a plain Error thrown in a route: no `code`, a status text in `error` and an
  // internal detail in `message`. Neither may reach the page; the fallback and the server log do.
  it('turns a 500 without a code into the fallback and a pointer to the server log', () => {
    const bug = {
      status: 500,
      ok: false,
      body: {
        statusCode: 500,
        error: 'Internal Server Error',
        message: "Cannot read properties of undefined (reading 'id')",
      },
    };
    const text = errorText(bug, 'The run list could not be loaded. Reload the page.');
    expect(text).toBe(
      'The run list could not be loaded. Reload the page. If it fails again, check the server log (HTTP 500).',
    );
    expect(text).not.toContain('Internal Server Error');
    expect(text).not.toContain('Cannot read');
  });

  it("keeps Fastify's message for a 4xx without a code, and ArtSCII's own 5xx sentence", () => {
    expect(
      errorText(
        {
          status: 404,
          ok: false,
          body: { statusCode: 404, error: 'Not Found', message: 'Route GET:/api/x not found' },
        },
        'x',
      ),
    ).toBe('Route GET:/api/x not found');
    expect(
      errorText({ status: 503, ok: false, body: { error: 'The runner is offline.' } }, 'x'),
    ).toBe('The runner is offline.');
  });

  it('falls back with the status', () => {
    expect(errorText({ status: 502, ok: false, body: 'Bad gateway' }, 'Could not save.')).toBe(
      'Could not save. (HTTP 502)',
    );
  });
});
