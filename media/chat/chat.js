(function () {
	const vscode = acquireVsCodeApi();
	const body = document.body;
	const fontSize = body.dataset.fontSize || "13";
	const fontFamily = body.dataset.fontFamily || "var(--vscode-font-family)";
	body.style.setProperty("--beget-chat-font-size", `${fontSize}px`);
	body.style.setProperty("--beget-chat-font-family", fontFamily);

	const models = JSON.parse(document.body.dataset.models || "[]");
	const activeModel = document.body.dataset.activeModel || "";
	const modelSelect = document.getElementById("modelSelect");
	for (const model of models) {
		const option = document.createElement("option");
		option.value = model.code;
		option.textContent = model.name;
		option.selected = model.code === activeModel;
		modelSelect.appendChild(option);
	}
	modelSelect.addEventListener("change", () => {
		vscode.postMessage({ type: "switchModel", code: modelSelect.value });
	});

	const messages = document.getElementById("messages");
	const question = document.getElementById("question");
	const loading = document.getElementById("loading");

	function escapeHtml(value) {
		return value.replace(/[&<>"']/g, (char) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
		);
	}

	function addMessage(role, text, error) {
		const block = document.createElement("div");
		block.className = "message " + (error ? "error" : role);
		block.innerHTML = escapeHtml(text);
		if (role === "assistant" && !error) {
			const actions = document.createElement("div");
			actions.className = "actions";
			const insert = document.createElement("button");
			insert.className = "secondary";
			insert.textContent = "Insert";
			insert.onclick = () => vscode.postMessage({ type: "insert", text });
			actions.appendChild(insert);
			block.appendChild(actions);
		}
		messages.appendChild(block);
		messages.scrollTop = messages.scrollHeight;
	}

	function send() {
		const value = question.value.trim();
		if (!value) {
			return;
		}
		vscode.postMessage({
			type: "send",
			request: {
				question: value,
				includeSelection: document.getElementById("selection").checked,
			},
		});
		question.value = "";
	}

	document.getElementById("send").onclick = send;
	document.getElementById("add").onclick = () => {
		const selection = document.getElementById("selection");
		selection.checked = !selection.checked;
	};
	document.getElementById("clear").onclick = () => {
		messages.replaceChildren();
		vscode.postMessage({ type: "clear" });
	};
	question.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			send();
		}
	});
	window.addEventListener("message", (event) => {
		const message = event.data;
		if (message.type === "loading") {
			loading.style.display = message.loading ? "block" : "none";
		}
		if (message.type === "message") {
			addMessage(message.role, message.text, false);
		}
		if (message.type === "error") {
			addMessage("assistant", message.text, true);
		}
	});
})();
