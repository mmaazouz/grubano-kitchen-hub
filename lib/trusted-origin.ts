/**
 * Server-only canonical origin for payment callbacks and token links.
 * NEXTAUTH_URL must be set explicitly at runtime: staging uses app.grubano.com,
 * production uses grubano.com. NODE_ENV cannot distinguish these deployments.
 * No fallback, public env, request URL or request headers may select the origin.
 * Local/mock tests must inject one of these explicit HTTPS origins as well.
 */
export function trustedOrigin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env.NEXTAUTH_URL
  // Validate the raw input BEFORE URL parsing (which can discard whitespace or
  // normalize backslashes, credentials, ports and other ambiguous input).
  if (
    !configured ||
    /[\s\u0000-\u001f\u007f]/.test(configured) ||
    !/^https:\/\/(?:grubano\.com|app\.grubano\.com)\/?$/i.test(configured)
  ) {
    // Do not log/echo configuration: malformed values might contain secrets.
    throw new Error('NEXTAUTH_URL must be an explicit trusted Grubano HTTPS origin')
  }
  return new URL(configured).origin
}
