// Error payloads (including errors in saved runs) are untrusted. Only these
// codes and local descriptions may reach the UI or a benchmark summary.
const messages: Record<string, string> = {
  inference_disabled: 'Live inference is disabled.',
  invalid_request: 'The gateway rejected the request parameters.',
  payload_too_large: 'The request exceeds the gateway size limit.',
  quota_exceeded: 'Request limit reached. Try again in one minute.',
  overloaded: 'The model is currently busy. Please try again in a few seconds.',
  model_not_found: 'The model was not found.',
  model_not_ready: 'The gateway could not confirm model residency.',
  capability_mismatch: 'The selected model does not support this task.',
  blocked_destination: 'The destination was blocked.',
  redirect_blocked: 'The gateway blocked a redirect.',
  backend_unreachable: 'The configured provider is unreachable.',
  upstream_http_error: 'Provider failed during generation.',
  upstream_disconnected: 'The provider disconnected before completion.',
  malformed_stream: 'The provider returned an invalid stream.',
  malformed_response: 'The gateway returned an unexpected response format.',
  timeout: 'The run exceeded the total time limit.',
  cancelled: 'The run was cancelled.',
  internal_error: 'The gateway encountered an internal error.',
  unauthenticated: 'Sign in is required.',
  membership_required: 'Your GitHub account is not authorised for this application.',
  auth_unavailable: 'Authentication verification is temporarily unavailable.',
  csrf_invalid: 'The request could not be verified. Reload and try again.',
}

export function knownGatewayError(code: unknown) {
  if (typeof code !== 'string' || !Object.hasOwn(messages, code)) return null
  return { code, message: messages[code] }
}
