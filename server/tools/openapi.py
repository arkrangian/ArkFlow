"""인터넷에 노출하지 않는 빌드 시점 OpenAPI 스냅샷."""
import argparse
import json
from pathlib import Path
import threading

from server import VERSION
from server.api.app import create_app
from server.api.boundary import Session

EXPECTED = {
    "syncToolHeads": ("put", "/tools/catalog", "N", "200"),
    "proposeToolTest": ("post", "/projects/{p}/tools/test-proposals", "N", "201"),
    "proposeResume": ("post", "/batches/{b}/resume", "W", "201"),
    "inventory": ("post", "/projects/{p}/inventory", "W", "200"),
    "profile": ("post", "/projects/{p}/profile", "B", "200"),
    "listSkills": ("get", "/skills", "W", "200"),
    "getSkill": ("get", "/skills/{s}", "W", "200"),
    "createSkill": ("post", "/skills", "W", "201"),
    "updateSkill": ("put", "/skills/{s}", "W", "200"),
    "deleteSkill": ("delete", "/skills/{s}", "W", "204"),
    "buildPrompt": ("post", "/conversations/{c}/prompt", "W", "200"),
    "applyReply": ("post", "/conversations/{c}/reply", "W", "200"),
    "readLog": ("get", "/executions/{e}/log", "W", "200"),
    "relayResult": ("post", "/conversations/{c}/result", "W", "200"),
    "getHealth": ("get", "/health", "B", "200"),
    "listProjects": ("get", "/projects", "W", "200"),
    "createProject": ("post", "/projects", "W", "201"),
    "updateProject": ("patch", "/projects/{p}", "W", "200"),
    "listDocuments": ("get", "/projects/{p}/documents", "W", "200"),
    "createDocument": ("post", "/projects/{p}/documents", "W", "201"),
    "getDocument": ("get", "/documents/{d}", "W", "200"),
    "moveDocument": ("patch", "/documents/{d}", "W", "200"),
    "deleteDocument": ("delete", "/documents/{d}", "W", "204"),
    "listEntries": ("get", "/projects/{p}/data", "W", "200"),
    "makeDirectory": ("post", "/projects/{p}/data/folders", "W", "201"),
    "renameEntry": ("patch", "/projects/{p}/data/entry", "W", "200"),
    "deleteEntry": ("delete", "/projects/{p}/data/entry", "W", "204"),
    "previewEntry": ("get", "/projects/{p}/data/preview", "W", "200"),
    "openImport": ("post", "/projects/{p}/imports", "N", "201"),
    "finishImport": ("post", "/imports/{j}/finish", "N", "200"),
    "getImport": ("get", "/imports/{j}", "B", "200"),
    "cancelImport": ("post", "/imports/{j}/cancel", "B", "202"),
    "getStorage": ("get", "/storage", "B", "200"),
    "updateStorage": ("put", "/storage", "W", "200"),
    "cleanupStorage": ("post", "/storage/cleanup", "W", "200"),
    "createConversation": ("post", "/projects/{p}/conversations", "W", "201"),
    "setScope": ("put", "/conversations/{c}/scope", "W", "200"),
    "closeConversation": ("delete", "/conversations/{c}", "W", "204"),
    "getProposal": ("get", "/proposals/{r}", "B", "200"),
    "rejectProposal": ("post", "/proposals/{r}/reject", "B", "204"),
    "prepareExecution": ("post", "/proposals/{r}/prepare", "N", "200"),
    "consumeProposal": ("post", "/proposals/{r}/consume", "N", "200"),
    "getExecution": ("get", "/executions/{e}", "B", "200"),
    "stopExecution": ("post", "/executions/{e}/stop", "B", "202"),
    "finishExecution": ("post", "/executions/{e}/finish", "N", "200"),
    "saveDocument": ("put", "/documents/{d}/content", "W", "200"),
    "listRevisions": ("get", "/documents/{d}/revisions", "W", "200"),
    "restoreRevision": ("post", "/documents/{d}/restore", "W", "200"),
    "listTables": ("get", "/projects/{p}/tables", "W", "200"),
    "getTable": ("get", "/tables/{t}", "W", "200"),
    "putImage": ("post", "/documents/{d}/attachments", "W", "201"),
    "getImage": ("get", "/attachments/{a}", "W", "200"),
}


def contract():
    api = create_app(None, Session(0, "", "", threading.Event()))
    schema = api.openapi()
    schema["components"]["securitySchemes"] = {
        key: {"type": "http", "scheme": "bearer"} for key in ("web", "native")
    }
    actual = {}
    for path, methods in schema["paths"].items():
        for method, operation in methods.items():
            boundary = operation["x-boundary"]
            operation["security"] = [
                {scheme: []} for kind, scheme in (("W", "web"), ("N", "native")) if boundary in (kind, "B")
            ]
            if method != "get":
                operation.setdefault("parameters", []).append({
                    "in": "header", "name": "Idempotency-Key", "required": True,
                    "schema": {"type": "string", "format": "uuid"},
                })
            oid = operation["operationId"]
            if oid in actual or not path.startswith("/api/v1/"):
                raise ValueError("연산 경계 오류")
            success, = [status for status in operation["responses"] if status.startswith("2")]
            actual[oid] = (method, path[len("/api/v1"):], boundary, success)
    if actual != EXPECTED or schema["info"]["version"] != VERSION:
        raise ValueError("M4 계약 불일치")
    return schema


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    data = contract()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print(f"OpenAPI {data['info']['version']} / {len(EXPECTED)} operations")
