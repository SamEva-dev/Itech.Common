using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Itech.Security.AuthGate;

public enum AuthGateSessionState { Active, Rejected, Unavailable }

/// <summary>Live check; no caching or forwarding of service credentials. Transport may retry a transient GET.</summary>
public sealed class AuthGateSessionValidator(IHttpClientFactory factory, ILogger<AuthGateSessionValidator> logger)
{
    internal const string HttpClientName = "Itech.Security.AuthGate.Session";

    private const int MaxConcurrentBindings = 256;
    private readonly object flightGate = new();
    private readonly Dictionary<(AuthGateOidcSettings Settings, string TokenDigest), TaskCompletionSource<AuthGateSessionState>> flights = new();

    public Task<AuthGateSessionState> ValidateAsync(AuthGateOidcSettings settings,
        string authorization, CancellationToken cancellationToken = default) =>
        settings.CoalesceConcurrentSessionChecks
            ? ValidateCoalescedAsync(settings, authorization, cancellationToken)
            : ValidateCoreAsync(settings, authorization, null, cancellationToken);

    private Task<AuthGateSessionState> ValidateCoalescedAsync(AuthGateOidcSettings settings,
        string authorization, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        settings.Validate();
        if (!TryReadBearer(authorization, out var header))
            return Task.FromResult(AuthGateSessionState.Rejected);
        var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(header!.Parameter!)));
        var key = (settings, digest);
        TaskCompletionSource<AuthGateSessionState> flight;
        bool start = false;
        lock (flightGate)
        {
            if (flights.TryGetValue(key, out var existing)) flight = existing;
            else
            {
                if (flights.Count >= MaxConcurrentBindings)
                    return Task.FromResult(AuthGateSessionState.Unavailable);
                flight = new(TaskCreationOptions.RunContinuationsAsynchronously);
                flights.Add(key, flight);
                start = true;
            }
        }
        if (start) _ = CompleteFlightAsync(key, header!.ToString(), flight);
        // A cancelled HTTP request must not cancel other callers. The shared request
        // is independently bounded by SessionTimeoutSeconds in ValidateCoreAsync.
        return flight.Task.WaitAsync(cancellationToken);
    }

    private async Task CompleteFlightAsync((AuthGateOidcSettings Settings, string TokenDigest) key,
        string authorization, TaskCompletionSource<AuthGateSessionState> flight)
    {
        var result = AuthGateSessionState.Unavailable;
        try { result = await ValidateCoreAsync(key.Settings, authorization, null, CancellationToken.None); }
        catch (Exception ex)
        {
            logger.LogWarning("AuthGate shared session validation unavailable ({ErrorType}).", ex.GetType().Name);
        }
        finally
        {
            lock (flightGate)
            {
                flights.Remove(key);
                flight.TrySetResult(result);
            }
        }
    }

    private static bool TryReadBearer(string authorization, out AuthenticationHeaderValue? header) =>
        AuthenticationHeaderValue.TryParse(authorization, out header) &&
        string.Equals(header.Scheme, "Bearer", StringComparison.OrdinalIgnoreCase) &&
        !string.IsNullOrWhiteSpace(header.Parameter) && header.Parameter.Length <= 16 * 1024 &&
        !header.Parameter.Any(c => char.IsWhiteSpace(c) || char.IsControl(c));

    public Task<AuthGateSessionState> ValidatePlatformAsync(AuthGateOidcSettings settings,
        string authorization, Guid subject, CancellationToken cancellationToken = default) =>
        subject == Guid.Empty || settings.AllowMissingClientBinding || settings.AdditionalClientId is not null
            ? Task.FromResult(AuthGateSessionState.Rejected)
            : ValidateCoreAsync(settings, authorization, subject, cancellationToken);

    private async Task<AuthGateSessionState> ValidateCoreAsync(AuthGateOidcSettings settings,
        string authorization, Guid? platformSubject, CancellationToken cancellationToken)
    {
        settings.Validate();
        if (!TryReadBearer(authorization, out var header))
            return AuthGateSessionState.Rejected;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(settings.SessionTimeoutSeconds));
            using var client = factory.CreateClient(HttpClientName);
            var endpoint = platformSubject.HasValue
                ? new Uri(new Uri(settings.Issuer, UriKind.Absolute), "/api/oidc/platform/session/validate")
                : settings.SessionEndpoint;
            using var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
            request.Headers.Authorization = header!;
            request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true, NoStore = true };
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeout.Token);
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                return AuthGateSessionState.Rejected;
            if (response.StatusCode != HttpStatusCode.OK) return AuthGateSessionState.Unavailable;
            if (!string.Equals(response.Content.Headers.ContentType?.MediaType, "application/json", StringComparison.OrdinalIgnoreCase))
                return AuthGateSessionState.Unavailable;
            var bytes = await AuthGateServiceUri.ReadBoundedAsync(response.Content, 16 * 1024, timeout.Token);
            using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8 });
            if (document.RootElement.ValueKind != JsonValueKind.Object) return AuthGateSessionState.Unavailable;
            var active = document.RootElement.EnumerateObject().Where(p => p.NameEquals("active")).ToArray();
            if (active.Length != 1) return AuthGateSessionState.Unavailable;
            if (platformSubject.HasValue && active[0].Value.ValueKind == JsonValueKind.True)
            {
                var subjects = document.RootElement.EnumerateObject()
                    .Where(p => string.Equals(p.Name, "subject", StringComparison.OrdinalIgnoreCase)).ToArray();
                if (subjects.Length != 1 || !subjects[0].NameEquals("subject") ||
                    subjects[0].Value.ValueKind != JsonValueKind.String ||
                    !Guid.TryParse(subjects[0].Value.GetString(), out var actual) || actual != platformSubject.Value)
                    return AuthGateSessionState.Unavailable;
                if (document.RootElement.EnumerateObject().Count(p =>
                    string.Equals(p.Name, "active", StringComparison.OrdinalIgnoreCase)) != 1)
                    return AuthGateSessionState.Unavailable;
            }
            return active[0].Value.ValueKind switch
            {
                JsonValueKind.True => AuthGateSessionState.Active,
                JsonValueKind.False => AuthGateSessionState.Rejected,
                _ => AuthGateSessionState.Unavailable
            };
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or JsonException or IOException)
        {
            logger.LogWarning("AuthGate session validation unavailable ({ErrorType}).", ex.GetType().Name);
            return AuthGateSessionState.Unavailable;
        }
    }
}
