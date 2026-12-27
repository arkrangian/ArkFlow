using System.IO;

namespace ArkFlow.Desktop;

// BRG-01. 클라이언트가 필요한 공개 작업대 경로만 연결한다. 네이티브 전용 연산은 허용하지 않는다.
internal static class WorkbenchPolicy
{
    internal const string BlobPrefix = "blob:" + TrustedPage.Origin + "/";

    public static bool Blob(string uri) =>
        uri.StartsWith(BlobPrefix, StringComparison.Ordinal) && BridgeSession.IsId(uri[BlobPrefix.Length..]);

    internal static bool Allows(string uri, int port, string method)
    {
        if (uri.StartsWith(TrustedPage.Origin + "/", StringComparison.Ordinal))
        {
            string filename = uri[(TrustedPage.Origin.Length + 1)..];
            if (method != "GET" || filename.Length == 0 || filename.Contains("..") ||
                filename.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('/' or '-' or '_' or '.')))
                return false;
            return filename == "index.html" ||
                Path.GetExtension(filename) is ".txt" or ".md" or ".ico" or ".svg" or ".woff2" or ".png" ||
                filename.StartsWith("assets/", StringComparison.Ordinal) && Path.GetExtension(filename) is ".js" or ".css";
        }
        if (method == "GET" && Blob(uri)) return true;
        string api = $"http://127.0.0.1:{port}/api/v1/";
        if (!uri.StartsWith(api, StringComparison.Ordinal)) return false;
        var path = uri[api.Length..].Split('?', 2)[0].Split('/');
        if (path.Length > 1 && path[0] != "storage" && !BridgeSession.IsId(path[1])) return false;
        bool read = method is "GET" or "OPTIONS";
        bool post = method is "POST" or "OPTIONS";
        bool rename = method is "PATCH" or "OPTIONS";
        bool delete = method is "DELETE" or "OPTIONS";
        bool put = method is "PUT" or "OPTIONS";
        return path switch
        {
            ["skills"] => read || post,
            ["skills", _] => read || put || delete,
            ["projects", _, "inventory" or "profile" or "conversations"] or
            ["conversations", _, "prompt" or "reply" or "result"] or
            ["batches", _, "resume"] or ["proposals", _, "reject"] or ["executions", _, "stop"] => post,
            ["conversations", _, "scope"] => put,
            ["conversations", _] => delete,
            ["proposals", _] or ["executions", _] or ["executions", _, "log"] => read,
            ["health"] or ["projects", _, "tables"] or ["tables", _] or ["attachments", _] or
            ["documents", _, "revisions"] or ["projects", _, "data"] or
            ["projects", _, "data", "preview"] or ["imports", _] => read,
            ["projects"] or ["projects", _, "documents"] => read || post,
            ["projects", _] => rename,
            ["documents", _] => read || rename || delete,
            ["documents", _, "content"] => put,
            ["documents", _, "attachments" or "restore"] or ["projects", _, "data", "folders"] or
            ["imports", _, "cancel"] or ["storage", "cleanup"] => post,
            ["projects", _, "data", "entry"] => rename || delete,
            ["storage"] => read || put,
            _ => false
        };
    }
}
