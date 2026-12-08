using System.Text.Json;
using System.Text.RegularExpressions;

namespace Ssam.Agent;

// Cookie transport remains private. Only bounded, named public routing metadata
// is excluded from substring redaction; unknown cookies remain sensitive.
internal static class CookieSensitivity
{
    private static readonly Dictionary<string, string> PublicMetadata = Load();
    private static Dictionary<string, string> Load()
    {
        using var stream = typeof(CookieSensitivity).Assembly.GetManifestResourceStream("public-cookie-metadata.json")
            ?? throw new InvalidOperationException("Cookie metadata policy is missing.");
        using var document = JsonDocument.Parse(stream);
        return document.RootElement.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.GetString()!, StringComparer.Ordinal);
    }
    internal static bool IsSensitive(string? name, string? value) => name is null || value is null
        || !PublicMetadata.Any(rule =>
            Regex.IsMatch(name, "\\A(?:" + rule.Key + ")\\z", RegexOptions.CultureInvariant)
            && Regex.IsMatch(value, "\\A(?:" + rule.Value + ")\\z", RegexOptions.CultureInvariant));
    // What signs a person in is long: a session id, a token. A value under this length (1, en, true) is found by chance in any
    // page, so it is never searched for; a longer one that a page echoes is taken out of the page, and the page is still read.
    internal const int SecretGradeLength = 16;
    internal static bool IsSecretGrade(string? name, string? value) => value is { Length: >= SecretGradeLength } && IsSensitive(name, value);
    // The secret-grade values of a Cookie header (name=value; name=value).
    internal static List<string> SecretGradeValues(string header)
    {
        var result = new List<string>();
        foreach (var pair in header.Split(';')) { var mark = pair.IndexOf('='); if (mark > 0 && IsSecretGrade(pair[..mark].Trim(), pair[(mark + 1)..].Trim())) result.Add(pair[(mark + 1)..].Trim()); }
        return result;
    }
}
