// App and render origin are the same site on the tailnet, so SameSite cookies do not
// stop a request that an output page sends to the API. A custom header does: a form or a sandboxed frame
// cannot set it without a CORS preflight, and the app answers no preflight.

export const STATE_CHANGE_HEADER = 'x-artscii-request';
export const STATE_CHANGE_HEADER_VALUE = '1';

/** Headers the UI adds to every POST, PUT, PATCH and DELETE it sends to the API. */
export const STATE_CHANGE_HEADERS: Readonly<Record<string, string>> = {
  [STATE_CHANGE_HEADER]: STATE_CHANGE_HEADER_VALUE,
};
