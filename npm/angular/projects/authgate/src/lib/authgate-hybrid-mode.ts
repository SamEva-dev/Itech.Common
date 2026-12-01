/** Authentication mechanisms supported by a consuming application.
 * This is a local session selection, never an authorization grant. */
export type AuthGateAuthenticationMode = 'legacy' | 'oidc';

export interface AuthGateHybridSessionEvidence {
  /** True only after the application's legacy session has been established/validated. */
  readonly legacyAuthenticated: boolean;
  /** True only after the OIDC session and required product bootstrap have been validated. */
  readonly oidcAuthenticated: boolean;
  /** Explicitly selected session mode, not the environment's default login mechanism.
   * Omit for a pre-existing, unambiguous session. */
  readonly selectedMode?: AuthGateAuthenticationMode | null;
}

export type AuthGateHybridSessionResolution =
  | { readonly status: 'authenticated'; readonly mode: AuthGateAuthenticationMode }
  | { readonly status: 'anonymous' | 'conflict' };

/** Select exactly one already validated session. No token inspection, persistence,
 * network, automatic SSO redirect or fallback to another mode takes place here.
 * The application must clear conflicting local state and choose its own login flow.
 * An explicit mode remains authoritative even if only the other session is valid.
 * Never derive either evidence flag merely from the presence of a stored token. */
export function resolveAuthGateHybridSession(
  evidence: AuthGateHybridSessionEvidence,
): AuthGateHybridSessionResolution {
  const { legacyAuthenticated, oidcAuthenticated, selectedMode } = evidence;
  if ((selectedMode != null && selectedMode !== 'legacy' && selectedMode !== 'oidc') ||
      typeof legacyAuthenticated !== 'boolean' || typeof oidcAuthenticated !== 'boolean') {
    return { status: 'conflict' };
  }
  // Two locally active credentials are ambiguous, even if a preference exists.
  // The consumer must finish its local mode transition before issuing requests.
  if (legacyAuthenticated && oidcAuthenticated) return { status: 'conflict' };
  if (selectedMode === 'legacy') {
    return legacyAuthenticated ? { status: 'authenticated', mode: 'legacy' } : { status: 'anonymous' };
  }
  if (selectedMode === 'oidc') {
    return oidcAuthenticated ? { status: 'authenticated', mode: 'oidc' } : { status: 'anonymous' };
  }
  if (oidcAuthenticated) return { status: 'authenticated', mode: 'oidc' };
  if (legacyAuthenticated) return { status: 'authenticated', mode: 'legacy' };
  return { status: 'anonymous' };
}
