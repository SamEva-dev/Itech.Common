namespace Itech.Security.AuthGate;

/// <summary>Authentication did not succeed because live session validation was unavailable.
/// Never represents an authenticated principal or a confirmed session denial.</summary>
public sealed class AuthGateSessionUnavailableException : Exception
{
    public AuthGateSessionUnavailableException() : base("AuthGate session validation unavailable.") { }
}
