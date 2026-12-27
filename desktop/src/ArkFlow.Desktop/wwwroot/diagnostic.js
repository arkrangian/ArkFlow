"use strict";
const channel = window.chrome?.webview;
const element = id => document.getElementById(id);
const show = (id, visible) => { element(id).hidden = !visible; };
const text = (id, value) => { element(id).textContent = value; };
const zone = element("drop");
let destination, active, generation, api, sequence = 0;

async function inspect(event) {
    const { port, session_token } = event.data;
    generation = event.data.generation;
    try {
        if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[\w-]{43}$/.test(session_token) ||
            !/^[0-9a-f]{32}$/.test(generation)) throw new Error();
        api = async (path, method = "GET", body) => {
            const headers = { Authorization: "Bearer " + session_token };
            if (body) headers["Content-Type"] = "application/json";
            if (method !== "GET") headers["Idempotency-Key"] = crypto.randomUUID();
            const response = await fetch("http://127.0.0.1:" + port + "/api/v1/" + path, {
                method, headers, body: JSON.stringify(body),
                credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000)
            });
            if (!response.ok) throw new Error();
            return response.json();
        };
        const status = await api("health");
        if (status.ready !== true || status.schema_version !== 2 || status.version !== "1.2.2")
            throw new Error();
        text("heading", "개인 작업공간이 준비되었습니다");
        text("message", "이 PC에서 로컬 서버와 저장소의 연결을 확인했습니다.");
        text("server", "연결됨");
        text("workspace", "정상");
        text("version", "v" + status.version);
        document.body.dataset.state = "ready";
        channel.addEventListener("message", receive);
        channel.postMessage("ready." + generation);
    } catch {
        document.body.dataset.state = "unavailable";
        channel.postMessage("unavailable." + generation);
        return;
    }
    await refresh();
}

async function refresh(create = false) {
    show("retry", false);
    show("start", false);
    destination = null;
    updateControls();
    try {
        const project = create
            ? await api("projects", "POST", { name: "내 프로젝트" })
            : (await api("projects?limit=1")).items[0];
        if (!project) {
            text("message", "‘내 프로젝트’를 만들고 이 PC의 파일이나 폴더를 복사해 보세요.");
            show("start", true);
            return;
        }
        const data = await api("projects/" + project.id + "/data?path=&limit=1");
        destination = Object.freeze({ project_id: project.id, target: "", target_version: data.entry_version });
        text("heading", "자료 가져오기");
        text("message", project.name + "  /  Data_Folder");
        show("import", true);
        updateControls();
    } catch {
        text("status", "대상 폴더를 확인하지 못했습니다. 연결과 저장 공간을 확인해 주세요.");
        show("retry", true);
    }
}

function updateControls() {
    const disabled = !destination || !!active;
    zone.setAttribute("aria-disabled", String(disabled));
    element("pick-file").disabled = element("pick-folder").disabled = disabled;
    show("activity", !!active);
}

function pickerRequired() {
    text("status", "모든 항목을 확인할 수 없어 복사하지 않았습니다. 파일 선택 또는 폴더 선택을 이용해 주세요.");
    element("pick-folder").focus();
}

function begin(kinds, files) {
    if (!destination || active) return;
    const request_id = generation + "." + crypto.randomUUID();
    const command = files ? "drop_import" : "pick_import";
    const payload = { ...destination, count: kinds.length, kinds };
    const message = { v: 1, request_id, command, payload };
    active = { request_id, destination };
    show("issues", false);
    element("issues").replaceChildren();
    element("progress").removeAttribute("value");
    element("cancel").disabled = true;
    updateControls();
    text("status", files ? "항목을 확인하고 있습니다." : "복사할 항목을 선택해 주세요.");
    try {
        if (files) channel.postMessageWithAdditionalObjects(message, files);
        else channel.postMessage(message);
    } catch {
        active = null;
        updateControls();
        if (files) pickerRequired();
        else text("status", "선택기를 열 수 없습니다. 앱을 다시 열어 주세요.");
    }
}

async function cancel() {
    const job = active;
    if (!job?.importId || job.stopping) return;
    job.stopping = true;
    element("cancel").disabled = true;
    text("status", "진행 중인 복사를 취소하고 있습니다.");
    try {
        await api("imports/" + job.importId + "/cancel", "POST");
    } catch {
        if (active !== job) return;
        job.stopping = false;
        element("cancel").disabled = false;
        text("status", "취소 요청을 전달하지 못했습니다. 다시 시도해 주세요.");
    }
}

function report(result) {
    const issues = result.items.filter(item => item.status !== "imported");
    const copied = result.items.length - issues.length;
    const summary = result.state === "cancelled" ? "복사 취소" : issues.length ? "일부 항목을 복사하지 못했습니다" : "복사 완료";
    text("status", summary + " · " + copied.toLocaleString("ko") + "개 복사됨");
    const details = document.createDocumentFragment();
    for (const item of issues) {
        const row = document.createElement("li");
        const reason = item.error === "QUOTA_EXCEEDED" ? "공간 부족" :
            item.status === "skipped" ? "이름 중복으로 건너뜀" : item.status === "cancelled" ? "취소됨" : "복사 실패";
        row.textContent = item.path + " · " + reason;
        details.append(row);
    }
    element("issues").replaceChildren(details);
    show("issues", issues.length > 0);
}

async function receive({ data }) {
    if (data.event) {
        if (!Number.isSafeInteger(data.seq) || data.seq <= sequence) return;
        sequence = data.seq;
        const detail = data.payload;
        if (data.event === "window_state_changed") document.body.dataset.window = detail.state;
        if (data.event !== "import_progress" || !active || active.request_id !== detail.request_id ||
            active.destination !== destination || active.stopping) return;
        active.importId = detail.import_id;
        element("cancel").disabled = false;
        element("progress").max = Math.max(detail.total_bytes, 1);
        element("progress").value = detail.done_bytes;
        text("status", "복사 중 · " + detail.done_bytes.toLocaleString("ko") + " / " +
            detail.total_bytes.toLocaleString("ko") + " 바이트");
        return;
    }
    if (!active || data.request_id !== active.request_id || active.destination !== destination) return;
    active = null;
    if (data.ok) report(data.result);
    else {
        const message = {
            CANCELLED: "선택을 취소했습니다.",
            VERSION_CONFLICT: "대상 폴더가 바뀌었습니다. 폴더를 확인하고 다시 선택해 주세요.",
            QUOTA_EXCEEDED: "저장 공간이 부족합니다.",
            BUSY: "진행 중인 작업이 끝난 후 다시 시도해 주세요."
        };
        if (data.error.code === "PICK_REQUIRED") {
            updateControls();
            pickerRequired();
            return;
        }
        text("status", message[data.error.code] ?? "자료를 가져오지 못했습니다. 원본과 대상 폴더를 확인해 주세요.");
    }
    await refresh();
}

// 탐색은 화면 전체에서 차단한다. 드롭 영역의 실제 사용자 동작만 네이티브에 전달한다.
function eligible(event) {
    return event.isTrusted && !active && destination && zone.contains(event.target) &&
        event.dataTransfer?.types.includes("Files");
}
function unhighlight() { delete zone.dataset.drag; }
for (const name of ["dragenter", "dragover"]) {
    document.addEventListener(name, event => {
        event.preventDefault();
        const allowed = eligible(event);
        if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? "copy" : "none";
        if (allowed) zone.dataset.drag = "on";
        else unhighlight();
    });
}
zone.addEventListener("dragleave", event => { if (!zone.contains(event.relatedTarget)) unhighlight(); });
window.addEventListener("blur", unhighlight);
document.addEventListener("dragend", unhighlight);
document.addEventListener("drop", event => {
    event.preventDefault();
    unhighlight();
    if (!eligible(event)) return;
    const entries = Array.from(event.dataTransfer.items).filter(item => item.kind === "file");
    const files = Array.from(event.dataTransfer.files);
    if (!files.length || entries.length !== files.length || files.length > 20000) return pickerRequired();
    const kinds = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i].webkitGetAsEntry?.();
        if (!entry || (!entry.isFile && !entry.isDirectory) || entry.name !== files[i].name)
            return pickerRequired();
        kinds.push(entry.isDirectory ? "folder" : "file");
    }
    begin(kinds, files);
});
element("create").addEventListener("click", () => refresh(true));
element("retry").addEventListener("click", () => { text("status", ""); refresh(); });
element("pick-file").addEventListener("click", () => begin(["file"]));
element("pick-folder").addEventListener("click", () => begin(["folder"]));
element("cancel").addEventListener("click", cancel);
channel?.addEventListener("message", inspect, { once: true });
