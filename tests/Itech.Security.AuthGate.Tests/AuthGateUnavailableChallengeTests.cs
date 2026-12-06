using Itech.Security.AuthGate;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Itech.Security.AuthGate.Tests;

public sealed class AuthGateUnavailableChallengeTests
{
    [Theory]
    [InlineData(true, false, true, true)]
    [InlineData(false, false, true, false)]
    [InlineData(true, true, true, false)]
    [InlineData(true, false, false, false)]
    public async Task OnlyOptedInOrdinaryUnavailableChallengeReturns503(
        bool optedIn, bool platform, bool unavailable, bool expected)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        var builder = services.AddAuthentication();
        var settings = new AuthGateOidcSettings("https://auth.example.invalid/", "api://example", "example-web")
        { DistinguishSessionUnavailable = optedIn };
        if (platform) builder.AddAuthGatePlatformOidc("test", settings);
        else builder.AddAuthGateOidc("test", settings);
        using var provider = services.BuildServiceProvider();
        var options = provider.GetRequiredService<IOptionsMonitor<JwtBearerOptions>>().Get("test");
        var http = new DefaultHttpContext { RequestServices = provider };
        http.Response.Body = new MemoryStream();
        var scheme = new AuthenticationScheme("test", null, typeof(JwtBearerHandler));
        var challenge = new JwtBearerChallengeContext(http, scheme, options, new AuthenticationProperties())
        {
            AuthenticateFailure = unavailable ? new AuthGateSessionUnavailableException() : new Exception("denied")
        };
        await options.Events.Challenge(challenge);
        Assert.Equal(expected, challenge.Handled);
        Assert.Equal(expected ? 503 : 200, http.Response.StatusCode);
        if (expected)
        {
            Assert.Equal("no-store", http.Response.Headers.CacheControl.ToString());
            http.Response.Body.Position = 0;
            using var reader = new StreamReader(http.Response.Body);
            Assert.Contains("AUTHGATE_HTTP_UNAVAILABLE", await reader.ReadToEndAsync());
        }
    }
}
