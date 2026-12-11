import { b64, createKeyPair, deriveChannel, open, randomId, seal, sha256Hex, thumbprint } from "./channel.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const ROLE = document.body.dataset.role;
const FRAGMENT = location.hash.replace(/^#/, "");

const el = (id) => document.getElementById(id);
const setStatus = (text, tone = "") => {
	const node = el("status");
	if (node === null) return;
	node.textContent = text;
	node.dataset.tone = tone;
};

const state = {
	sessionId: null,
	role: null,
	key: null,
	keyPair: null,
	counterpartJwk: null,
	hostThumbprint: null,
	peerThumbprint: null,
	outgoing: new Map(),
	incoming: new Map(),
};

const transferTemplate = `
  <p class="fingerprint">세션 지문: <code id="fingerprint">…</code></p>
  <div class="compose">
    <label for="outgoing-text">텍스트 (키/토큰 붙여넣기)</label>
    <textarea id="outgoing-text" rows="4" placeholder="여기에 붙여넣으면 암호화되어 전송됩니다"></textarea>
    <button id="send-text" type="button" disabled>텍스트 전송</button>
  </div>
  <div class="compose">
    <label for="file-input">파일 (최대 1MB)</label>
    <input id="file-input" type="file" />
    <button id="send-file" type="button" disabled>파일 전송</button>
  </div>
  <div class="columns">
    <section><h3>받은 요청</h3><div id="incoming"></div></section>
    <section><h3>보낸 요청</h3><div id="outgoing"></div></section>
  </div>
  <section><h3>받은 내용</h3><div id="received"></div></section>
`;

const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
const queue = [];
ws.addEventListener("open", () => {
	while (queue.length) ws.send(queue.shift());
});
const sendRaw = (value) => {
	const text = JSON.stringify(value);
	if (ws.readyState === 1) ws.send(text);
	else queue.push(text);
};
const sendEncrypted = async (payload) => {
	if (state.key === null) return;
	const sealed = await seal(state.key, payload, state.sessionId);
	sendRaw({ t: "enc", ...sealed });
};

const formatBytes = (n) =>
	n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;

const mountTransfer = () => {
	const panel = el("transfer");
	panel.hidden = false;
	panel.innerHTML = transferTemplate;
	el("send-text").addEventListener("click", () => {
		const text = el("outgoing-text").value;
		if (text.length === 0) return;
		if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES)
			return setStatus("텍스트가 너무 큽니다 (256KB 이하)", "warn");
		const id = randomId();
		state.outgoing.set(id, { id, kind: "text", text });
		renderOutgoing({ id, kind: "text", size: new TextEncoder().encode(text).length });
		void sendEncrypted({ kind: "offer", id, contentType: "text", size: new TextEncoder().encode(text).length });
	});
	el("send-file").addEventListener("click", () => {
		const file = el("file-input").files?.[0];
		if (!file) return;
		if (file.size > MAX_FILE_BYTES) return setStatus("파일이 1MB를 넘습니다", "warn");
		const reader = new FileReader();
		reader.onload = () => {
			const id = randomId();
			state.outgoing.set(id, {
				id,
				kind: "file",
				name: file.name,
				size: file.size,
				mime: file.type || "application/octet-stream",
				bytes: reader.result,
			});
			renderOutgoing({ id, kind: "file", name: file.name, size: file.size });
			void sendEncrypted({
				kind: "offer",
				id,
				contentType: "file",
				name: file.name,
				size: file.size,
				mime: file.type || "application/octet-stream",
			});
		};
		reader.readAsArrayBuffer(file);
	});
};

const renderOutgoing = (offer) => {
	const card = document.createElement("div");
	card.className = "card offer";
	const title = document.createElement("p");
	title.textContent =
		offer.kind === "file"
			? `파일 · ${offer.name} (${formatBytes(offer.size)})`
			: `텍스트 (${formatBytes(offer.size ?? 0)})`;
	const status = document.createElement("p");
	status.className = "muted";
	status.textContent = "승인 대기";
	card.dataset.offerId = offer.id;
	card.append(title, status);
	el("outgoing").append(card);
};

const setOutgoingStatus = (id, text) => {
	const card = document.querySelector(`#outgoing [data-offer-id="${id}"] .muted`);
	if (card !== null) card.textContent = text;
};

const renderIncoming = (offer) => {
	state.incoming.set(offer.id, offer);
	const card = document.createElement("div");
	card.className = "card offer";
	const title = document.createElement("p");
	title.textContent =
		offer.contentType === "file"
			? `파일 · ${offer.name} (${formatBytes(offer.size)})`
			: `텍스트 (${formatBytes(offer.size)})`;
	const hint = document.createElement("p");
	hint.className = "muted";
	hint.textContent = "승인해야 내용을 받습니다";
	const accept = document.createElement("button");
	accept.type = "button";
	accept.textContent = "수락";
	const decline = document.createElement("button");
	decline.type = "button";
	decline.className = "ghost";
	decline.textContent = "거절";
	accept.addEventListener("click", () => {
		void sendEncrypted({ kind: "decision", id: offer.id, accept: true });
		accept.disabled = true;
		decline.disabled = true;
		hint.textContent = "수락함 — 내용 대기";
	});
	decline.addEventListener("click", () => {
		void sendEncrypted({ kind: "decision", id: offer.id, accept: false });
		state.incoming.delete(offer.id);
		card.remove();
	});
	card.append(title, hint, accept, decline);
	el("incoming").append(card);
};

const showReceivedText = (text) => {
	const block = document.createElement("pre");
	block.className = "received-text";
	block.textContent = text;
	el("received").append(block);
};

const showReceivedFile = (name, mime, bytes) => {
	const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	link.textContent = `저장: ${name} (${formatBytes(bytes.byteLength)})`;
	const row = document.createElement("p");
	row.append(link);
	el("received").append(row);
};

const handlePayload = async (payload) => {
	if (payload.kind === "offer") {
		renderIncoming(payload);
		return;
	}
	if (payload.kind === "decision") {
		const mine = state.outgoing.get(payload.id);
		if (mine === undefined) return;
		if (!payload.accept) {
			setOutgoingStatus(payload.id, "상대가 거절함");
			return;
		}
		setOutgoingStatus(payload.id, "수락됨 — 전송 중");
		if (mine.kind === "text") {
			await sendEncrypted({ kind: "content", id: payload.id, text: mine.text });
		} else {
			await sendEncrypted({
				kind: "content",
				id: payload.id,
				dataB64: b64(mine.bytes),
				name: mine.name,
				mime: mine.mime,
			});
		}
		setOutgoingStatus(payload.id, "전송 완료");
		return;
	}
	if (payload.kind === "content") {
		const offer = state.incoming.get(payload.id);
		if (offer === undefined) return;
		if (offer.contentType === "text") showReceivedText(String(payload.text ?? ""));
		else if (typeof payload.dataB64 === "string") {
			if (payload.dataB64.length > MAX_FILE_BYTES * 1.4) return setStatus("파일이 1MB를 넘어 거부됨", "warn");
			showReceivedFile(
				offer.name ?? "file.bin",
				offer.mime ?? "application/octet-stream",
				Uint8Array.from(atob(payload.dataB64), (c) => c.charCodeAt(0)),
			);
		}
		state.incoming.delete(payload.id);
		setStatus("내용을 받았습니다", "ok");
	}
};

const finishHandshake = async () => {
	const own = state.keyPair?.publicJwk ?? null;
	const other = state.counterpartJwk;
	if (own === null || other === null) return;
	const hostJwk = state.role === "host" ? own : other;
	const peerJwk = state.role === "host" ? other : own;
	const hostThumbprint = await thumbprint(hostJwk);
	const peerThumbprint = await thumbprint(peerJwk);
	const channel = await deriveChannel({
		privateKey: state.keyPair.privateKey,
		peerJwk: other,
		hostThumbprint,
		peerThumbprint,
	});
	state.key = channel.key;
	state.hostThumbprint = hostThumbprint;
	state.peerThumbprint = peerThumbprint;
	el("fingerprint").textContent = channel.fingerprint;
	el("send-text").disabled = false;
	el("send-file").disabled = false;
	setStatus(`암호화 채널 준비됨 · 지문 ${channel.fingerprint}`, "ok");
};

const beginPaired = async (msg) => {
	state.sessionId = msg.sessionId;
	state.role = msg.role;
	state.keyPair = await createKeyPair();
	mountTransfer();
	const approval = el("approval");
	if (approval !== null) approval.hidden = true;
	const codePanel = el("code-panel");
	if (codePanel !== null) codePanel.hidden = true;
	setStatus("승인됨 — 키 교환 중", "ok");
	if (state.role === "host") sendRaw({ t: "kx", pub: state.keyPair.publicJwk });
};

const countdownTimer = setInterval(() => {
	const node = el("code-expiry");
	const expiry = Number(node?.dataset.expiresAt ?? 0);
	if (!expiry) return;
	const left = Math.max(0, Math.round((expiry - Date.now()) / 1000));
	node.textContent = left > 0 ? `남은 시간 ${left}초` : "코드 만료 — 새 코드를 발급하세요";
}, 1000);

const showCode = (info) => {
	if (info === null) return;
	el("code-panel").hidden = false;
	el("code-value").textContent = info.code;
	el("pair-url").textContent = info.url;
	el("code-expiry").dataset.expiresAt = String(info.expiresAt);
};

const handleMessage = async (msg) => {
	switch (msg.t) {
		case "host_ok":
			showCode(msg.code);
			setStatus("승인 콘솔 연결됨", "ok");
			return;
		case "code":
			showCode({ code: msg.code, url: msg.url, expiresAt: msg.expiresAt });
			return;
		case "pending": {
			const card = document.createElement("div");
			card.className = "card request";
			card.dataset.sessionId = msg.sessionId;
			const text = document.createElement("p");
			text.textContent = "새 페어링 요청 — 승인할까요?";
			const accept = document.createElement("button");
			accept.type = "button";
			accept.textContent = "승인";
			accept.addEventListener("click", () => sendRaw({ t: "approve", sessionId: msg.sessionId }));
			const reject = document.createElement("button");
			reject.type = "button";
			reject.className = "ghost";
			reject.textContent = "거절";
			reject.addEventListener("click", () => sendRaw({ t: "deny", sessionId: msg.sessionId }));
			card.append(text, accept, reject);
			el("requests").append(card);
			setStatus("승인 대기 중인 요청이 있습니다", "warn");
			return;
		}
		case "pending_gone":
			document.querySelector(`[data-session-id="${msg.sessionId}"]`)?.remove();
			return;
		case "pair_pending":
			setStatus("승인 대기 — 이쪽 화면에서 승인해 주세요", "warn");
			return;
		case "pair_denied": {
			const reasons = {
				bad_code: "코드가 올바르지 않습니다",
				expired: "코드가 만료되었습니다",
				used: "이미 사용된 코드입니다",
				denied: "상대가 연결을 거절했습니다",
				timeout: "승인 시간이 초과되었습니다",
				rate_limited: "시도가 너무 많습니다 — 잠시 후 다시",
			};
			setStatus(reasons[msg.reason] ?? `거부됨 (${msg.reason})`, "warn");
			return;
		}
		case "paired":
			await beginPaired(msg);
			return;
		case "kx":
			state.counterpartJwk = msg.pub;
			if (state.role === "peer") sendRaw({ t: "kx", pub: state.keyPair.publicJwk });
			await finishHandshake();
			return;
		case "enc":
			try {
				await handlePayload(await open(state.key, msg.iv, msg.ct, state.sessionId));
			} catch {
				setStatus("복호화 실패 — 폐기", "warn");
			}
			return;
		case "peer_gone":
			setStatus("상대 연결이 종료되었습니다", "warn");
			for (const id of ["send-text", "send-file"]) {
				const button = el(id);
				if (button !== null) button.disabled = true;
			}
			return;
		case "error":
			setStatus(`오류: ${msg.code}`, "warn");
			return;
		default:
			return;
	}
};

let chain = Promise.resolve();
ws.addEventListener("message", (event) => {
	const msg = JSON.parse(String(event.data));
	chain = chain.then(() => handleMessage(msg)).catch(() => setStatus("메시지 처리 오류 — 폐기", "warn"));
});

ws.addEventListener("close", () => {
	clearInterval(countdownTimer);
	setStatus("연결이 끊겼습니다 — 페이지를 새로고침하세요", "warn");
});

if (ROLE === "host") {
	el("new-code").addEventListener("click", () => sendRaw({ t: "newcode" }));
	const token = FRAGMENT.startsWith("t=") ? FRAGMENT.slice(2) : FRAGMENT;
	if (token.length === 0) setStatus("터미널에 표시된 승인 URL로 열어야 합니다", "warn");
	else sendRaw({ t: "host", token });
} else if (ROLE === "peer") {
	if (FRAGMENT.length === 0 || FRAGMENT.startsWith("t=")) {
		setStatus("링크에 페어링 코드가 없습니다 — 상대가 보낸 URL을 그대로 여세요", "warn");
	} else {
		setStatus("페어링 요청 중…");
		chain = chain.then(async () => sendRaw({ t: "pair", codeHash: await sha256Hex(FRAGMENT.toUpperCase()) }));
	}
}
