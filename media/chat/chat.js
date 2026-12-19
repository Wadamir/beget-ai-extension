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
    const loading = document.getElementById("loading");
    const contextBadge = document.getElementById("contextBadge");
    const contextBadgeLabel = document.getElementById("contextBadgeLabel");

    function addMessage(role, text, error) {
        const block = document.createElement("div");
        block.className = "message " + (error ? "error" : role);

        if (role !== "assistant" || error) {
            block.textContent = text;
            messages.appendChild(block);
            messages.scrollTop = messages.scrollHeight;
            return;
        }

        const codePattern = /```(?:[^\n]*\r?\n)?([\s\S]*?)```/g;
        let lastIndex = 0;
        let match;

        while ((match = codePattern.exec(text)) !== null) {
            const prose = text.slice(lastIndex, match.index);
            if (prose.trim()) {
                const p = document.createElement("div");
                p.textContent = prose.trim();
                block.appendChild(p);
            }

            const cleanCode = match[1].replace(/\r?\n$/, "");
            const wrapper = document.createElement("div");
            wrapper.className = "code-block";

            const toolbar = document.createElement("div");
            toolbar.className = "code-actions";

            const diffBtn = document.createElement("button");
            diffBtn.textContent = "Apply (Diff)";
            diffBtn.title = "Preview and apply changes to the saved editor selection";
            diffBtn.setAttribute("aria-label", "Preview and apply changes");
            diffBtn.onclick = () => vscode.postMessage({ type: "applyDiff", text: cleanCode });

            const insertBtn = document.createElement("button");
            insertBtn.className = "secondary";
            insertBtn.textContent = "Insert";
            insertBtn.title = "Insert snippet at the cursor";
            insertBtn.setAttribute("aria-label", "Insert code snippet");
            insertBtn.onclick = () => vscode.postMessage({ type: "insert", text: cleanCode });

            const pre = document.createElement("pre");
            pre.textContent = cleanCode;

            toolbar.append(diffBtn, insertBtn);
            wrapper.append(toolbar, pre);
            block.appendChild(wrapper);
            lastIndex = codePattern.lastIndex;
        }

        const remainingText = text.slice(lastIndex);
        if (remainingText.trim()) {
            const p = document.createElement("div");
            p.textContent = remainingText.trim();
            block.appendChild(p);
        }

        messages.appendChild(block);
        messages.scrollTop = messages.scrollHeight;
    }

    const questionEl = document.getElementById('question');
    const sendBtn = document.getElementById('send');
    const sendIcon = sendBtn.innerHTML;
    const stopIcon = `
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16"/>
            <path d="M5 6.5A1.5 1.5 0 0 1 6.5 5h3A1.5 1.5 0 0 1 11 6.5v3A1.5 1.5 0 0 1 9.5 11h-3A1.5 1.5 0 0 1 5 9.5z"/>
        </svg>`;

    function send() {
        if (isLoading) {
            vscode.postMessage({ type: "cancel" });
            return;
        }
        if (isComposing) {
            return;
        }
        const value = questionEl.value.trim();
        if (!value) {
            return;
        }
        vscode.postMessage({
            type: "send",
            request: { question: value },
        });
        questionEl.value = "";
        syncSendState();
    }

    let isLoading = false;
    let isComposing = false;

    const isBlank = () => questionEl.value.trim().length === 0;

    function syncSendState() {
        if (isLoading) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = stopIcon;
            sendBtn.title = "Stop response";
            sendBtn.setAttribute("aria-label", "Stop response");
            return;
        }
        sendBtn.innerHTML = sendIcon;
        sendBtn.title = "Send";
        sendBtn.setAttribute("aria-label", "Send");
        sendBtn.disabled = isBlank() || isLoading || isComposing;
    }

    questionEl.addEventListener('input', syncSendState);
    questionEl.addEventListener('compositionstart', () => {
        isComposing = true;
        syncSendState();
    });
    questionEl.addEventListener('compositionend', () => {
        isComposing = false;
        syncSendState();
    });

    syncSendState(); // Send button disabled initially if blank

    document.getElementById("send").onclick = send;
    document.getElementById("add").onclick = () => {
        const selection = document.getElementById("selection");
        selection.checked = !selection.checked;
    };
    document.getElementById("clear").onclick = () => {
        messages.replaceChildren();
        vscode.postMessage({ type: "clear" });
    };
    questionEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            send();
        }
    });
    window.addEventListener("message", (event) => {
        const message = event.data;
        if (message.type === "loading") {
            isLoading = message.loading;
            loading.style.display = message.loading ? "block" : "none";
            syncSendState();
        }
        if (message.type === "message") {
            addMessage(message.role, message.text, false);
        }
        if (message.type === "error") {
            addMessage("assistant", message.text, true);
        }
        if (message.type === "contextUpdate") {
            const label = (message.label || "").trim();
            contextBadgeLabel.textContent = label;
            contextBadge.hidden = !label;
        }
    });
    vscode.postMessage({ type: "ready" });
})();
