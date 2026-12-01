using System.Security.Claims;
using Itech.Security.AuthGate;
using Microsoft.Extensions.DependencyInjection;

namespace Itech.Security.AuthGate.Tests;

public sealed class AdditionalOidcClientTests
{
    private static readonly AuthGateOidcSettings Web = new("https://auth.example.invalid/", "api://mobione", "mobione-web");
    private static ClaimsPrincipal Principal(string? client, string? azp, string audience = "api://mobione")
    {
        var claims = new List<Claim> { new("sub", Guid.NewGuid().ToString()), new("aud", audience), new("jti", "token") };
        if (client is not null) claims.Add(new("client_id", client));
        if (azp is not null) claims.Add(new("azp", azp));
        return new ClaimsPrincipal(new ClaimsIdentity(claims, "Bearer"));
    }

    [Theory]
    [InlineData("mobione-web", "mobione-web", "api://mobione", "mobione-web")]
    [InlineData("mobione-mobile", "mobione-mobile", "api://mobione", "mobione-mobile")]
    [InlineData(null, "mobione-mobile", "api://mobione", "mobione-mobile")]
    [InlineData("mobione-mobile", "mobione-web", "api://mobione", null)]
    [InlineData("locaguest-web", "locaguest-web", "api://mobione", null)]
    [InlineData(null, null, "api://mobione", null)]
    [InlineData("mobione-mobile", "mobione-mobile", "MobiOne", null)]
    public void Explicit_secondary_binding_retains_real_client(string? client, string? azp, string audience, string? expected)
    {
        var settings = Web with { AdditionalClientId = "mobione-mobile" };
        settings.Validate();
        Assert.Equal(expected, AuthGateTokenContext.Resolve(Principal(client, azp, audience), settings)?.ClientId);
    }

    [Fact] public void Existing_settings_do_not_accept_mobile() =>
        Assert.Null(AuthGateTokenContext.Resolve(Principal("mobione-mobile", "mobione-mobile"), Web));
    [Fact] public void Additional_binding_requires_explicit_claims() =>
        Assert.Throws<InvalidOperationException>(() => (Web with { AdditionalClientId = "mobione-mobile", AllowMissingClientBinding = true }).Validate());
    [Fact] public void Additional_binding_cannot_duplicate_primary() =>
        Assert.Throws<InvalidOperationException>(() => (Web with { AdditionalClientId = "mobione-web" }).Validate());
    [Fact] public void Platform_scheme_rejects_multiple_clients() =>
        Assert.Throws<InvalidOperationException>(() => new ServiceCollection().AddAuthentication()
            .AddAuthGatePlatformOidc("test", Web with { AdditionalClientId = "mobione-mobile" }));
}
