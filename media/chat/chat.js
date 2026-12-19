(function () {
    const vscode = acquireVsCodeApi();
    const body = document.body;
    const fontSize = body.dataset.fontSize || "13";
    const fontFamily = body.dataset.fontFamily || "var(--vscode-font-family)";
    body.style.setProperty("--beget-chat-font-size", `${fontSize}px`);
    body.style.setProperty("--beget-chat-font-family", fontFamily);

    let models = JSON.parse(document.body.dataset.models || "[]");
    const activeModel = document.body.dataset.activeModel || "";
    const activeReasoningEffort = document.body.dataset.reasoningEffort || "auto";
    const i18n = JSON.parse(document.body.dataset.i18n || "{}");
    const modelSelect = document.getElementById("modelSelect");
    const reasoningEffortSelect = document.getElementById("reasoningEffortSelect");
    const questionEl = document.getElementById("question");
    const slashMenu = document.getElementById("slashMenu");
    const manageModelsBtn = document.getElementById("manageModels");
    const sendBtn = document.getElementById("send");
    const sessionSelect = document.getElementById("sessionSelect");
    const newSessionBtn = document.getElementById("newSession");
    const deleteSessionBtn = document.getElementById("deleteSession");
    const renameSessionBtn = document.getElementById("renameSession");
    const sessionSearch = document.getElementById("sessionSearch");
    const exportSessionBtn = document.getElementById("exportSession");
    const resizeQuestion = () => {
        const style = getComputedStyle(questionEl);
        const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(fontSize) * 1.15;
        const paddingTop = Number.parseFloat(style.paddingTop) || 0;
        const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
        const verticalPadding = paddingTop + paddingBottom;
        const minHeight = lineHeight + verticalPadding;
        const maxHeight = (lineHeight * 11) + verticalPadding;

        questionEl.style.height = "auto";
        const nextHeight = Math.min(maxHeight, Math.max(minHeight, questionEl.scrollHeight));
        questionEl.style.height = `${nextHeight}px`;
        questionEl.style.overflowY = questionEl.scrollHeight > maxHeight ? "auto" : "hidden";
    };
    questionEl.placeholder = i18n.messagePlaceholder || "";
    questionEl.title = i18n.message || "";
    questionEl.setAttribute("aria-label", i18n.message || "");
    slashMenu.setAttribute("aria-label", i18n.slashCommands || "");
    manageModelsBtn.title = i18n.manageModels || "";
    manageModelsBtn.setAttribute("aria-label", i18n.manageModels || "");
    modelSelect.title = i18n.model || "";
    reasoningEffortSelect.title = i18n.reasoningEffort || "Reasoning effort";
    reasoningEffortSelect.setAttribute("aria-label", i18n.reasoningEffort || "Reasoning effort");
    reasoningEffortSelect.options[0].textContent = i18n.reasoningAuto || "Auto";
    reasoningEffortSelect.options[1].textContent = i18n.reasoningLow || "Low";
    reasoningEffortSelect.options[2].textContent = i18n.reasoningMedium || "Medium";
    reasoningEffortSelect.options[3].textContent = i18n.reasoningHigh || "High";
    sendBtn.title = i18n.send || "";
    sendBtn.setAttribute("aria-label", i18n.send || "");
    sessionSelect.title = i18n.sessionTitle || "Chat sessions";
    sessionSelect.setAttribute("aria-label", i18n.sessionTitle || "Chat sessions");
    newSessionBtn.title = i18n.newChat || "New chat";
    newSessionBtn.setAttribute("aria-label", i18n.newChat || "New chat");
    deleteSessionBtn.title = i18n.deleteSession || "Delete current chat";
    deleteSessionBtn.setAttribute("aria-label", i18n.deleteSession || "Delete current chat");
    renameSessionBtn.title = i18n.renameChat || "Rename chat";
    renameSessionBtn.setAttribute("aria-label", i18n.renameChat || "Rename chat");
    function formatRoubles(value) {
        const numericValue = Number(value);
        const safeValue = Number.isFinite(numericValue) ? numericValue : 0;
        return new Intl.NumberFormat("en-US", {
            useGrouping: false,
            minimumFractionDigits: 0,
            maximumFractionDigits: 2,
        }).format(safeValue);
    }
    function renderModels(list, currentCode) {
        modelSelect.replaceChildren();
        for (const model of list) {
            const option = document.createElement("option");
            option.value = model.code;
            const priceHint =
                model.inputPrice || model.outputPrice
                    ? ` · ${formatRoubles(model.inputPrice ?? 0)}/${formatRoubles(model.outputPrice ?? 0)} ₽`
                    : "";
            option.textContent = `${model.name}${priceHint}`;
            option.selected = model.code === currentCode;
            modelSelect.appendChild(option);
        }
    }
    renderModels(models, activeModel);
    modelSelect.addEventListener("change", () => {
        vscode.postMessage({ type: "switchModel", code: modelSelect.value });
    });
    reasoningEffortSelect.value = ["auto", "low", "medium", "high"].includes(activeReasoningEffort)
        ? activeReasoningEffort
        : "auto";
    reasoningEffortSelect.addEventListener("change", () => {
        vscode.postMessage({ type: "switchReasoningEffort", effort: reasoningEffortSelect.value });
    });
    let activeSessionId = "";
    function renderSessions(sessions, currentId) {
        activeSessionId = currentId || "";
        sessionSelect.replaceChildren();
        for (const session of sessions || []) {
            const option = document.createElement("option");
            option.value = session.id;
            option.textContent = session.title || i18n.newChat || "New chat";
            option.selected = session.id === activeSessionId;
            sessionSelect.appendChild(option);
        }
    }
    sessionSelect.addEventListener("change", () => {
        vscode.postMessage({ type: "switchSession", id: sessionSelect.value });
    });
    newSessionBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "newSession" });
    });
    deleteSessionBtn.addEventListener("click", () => {
        if (activeSessionId) {
            vscode.postMessage({ type: "deleteSession", id: activeSessionId });
        }
    });
    renameSessionBtn.addEventListener("click", () => {
        if (activeSessionId) {
            vscode.postMessage({ type: "renameSession" });
        }
    });
    let sessionSearchTimer = null;
    sessionSearch.addEventListener("input", () => {
        if (sessionSearchTimer) {
            clearTimeout(sessionSearchTimer);
        }
        sessionSearchTimer = setTimeout(() => {
            vscode.postMessage({ type: "searchSessions", query: sessionSearch.value });
        }, 150);
    });
    exportSessionBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "exportSession" });
    });
    document.getElementById("manageModels").onclick = () => {
        vscode.postMessage({ type: "manageModels" });
    };

    const messages = document.getElementById("messages");
    const loading = document.getElementById("loading");
    const activeBadge = document.getElementById("activeBadge");
    const contextBadgeLabel = document.getElementById("contextBadgeLabel");
    const contextBadgeIcon = document.getElementById("contextBadgeIcon");
    const addContextBtn = document.getElementById("addContextBtn");
    const extraBadges = document.getElementById("extraBadges");
    addContextBtn.title = i18n.addContext || "Add context";
    addContextBtn.setAttribute("aria-label", i18n.addContext || "Add context");
    addContextBtn.onclick = () => {
        vscode.postMessage({ type: "openAttachmentMenu" });
    };
    let loadingTimer = null;
    let loadingStartedAt = 0;
    let loadingStatusTimer = null;
    let streamingAssistantRow = null;

    function formatTime(value) {
        const date = value ? new Date(value) : new Date();
        return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }

    function formatDuration(milliseconds) {
        const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
        if (totalSeconds < 60) {
            return `${totalSeconds} ${i18n.seconds || "s"}`;
        }
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return seconds
            ? `${minutes} ${i18n.minutes || "min"} ${seconds} ${i18n.seconds || "s"}`
            : `${minutes} ${i18n.minutes || "min"}`;
    }

    function createMeta(value) {
        const meta = document.createElement("div");
        meta.className = "message-meta";
        meta.textContent = value;
        return meta;
    }

    function getFileIcon(fileName) {
        const extension = fileName.includes(".")
            ? fileName.split(".").pop().toLowerCase()
            : "";
        const fileTypes = {
            js: "JS", jsx: "JSX", mjs: "MJS", cjs: "CJS",
            ts: "TS", tsx: "TSX", css: "CSS", scss: "SCSS",
            sass: "SASS", less: "LESS", html: "HTML", htm: "HTML",
            json: "{}", md: "MD", py: "PY", rb: "RB", php: "PHP",
            java: "JAVA", c: "C", h: "H", cpp: "C++", cs: "C#",
            go: "GO", rs: "RS", swift: "SWIFT", kt: "KT",
            sh: "SH", bash: "SH", zsh: "SH", sql: "SQL",
            vue: "VUE", svelte: "SV", xml: "XML", yaml: "YML",
            yml: "YML", toml: "TOML",
        };
        return fileTypes[extension] || (extension ? extension.toUpperCase().slice(0, 4) : "FILE");
    }

    function getFileIconColor(fileName) {
        const extension = fileName.includes(".")
            ? fileName.split(".").pop().toLowerCase()
            : "";
        const colors = {
            js: "yellow", jsx: "yellow", mjs: "yellow", cjs: "yellow",
            ts: "blue", tsx: "blue", c: "blue", h: "blue", cpp: "blue",
            css: "purple", less: "purple", kt: "purple",
            scss: "pink", sass: "pink",
            html: "orange", htm: "orange", rs: "orange", swift: "orange",
            go: "cyan", sql: "cyan",
            py: "green", cs: "green", sh: "green", bash: "green",
            zsh: "green", vue: "green", svelte: "orange",
            rb: "red", java: "red", php: "indigo", yaml: "red", yml: "red",
        };
        return colors[extension] || "gray";
    }

    async function copyText(button, text) {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.select();
            document.execCommand("copy");
            textarea.remove();
        }
        button.classList.add("copied");
        button.title = i18n.copied || "Copied";
        button.setAttribute("aria-label", i18n.copied || "Copied");
        setTimeout(() => {
            button.classList.remove("copied");
            button.title = i18n.copy || "Copy answer";
            button.setAttribute("aria-label", i18n.copy || "Copy answer");
        }, 1500);
    }

    function createCopyButton(text) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "copy-btn";
        button.title = i18n.copy || "Copy answer";
        button.setAttribute("aria-label", i18n.copy || "Copy answer");
        button.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
                <path fill-rule="evenodd" d="M4 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1z"/>
            </svg>`;
        button.onclick = () => void copyText(button, text);
        return button;
    }

    function addMessage(role, text, error, metadata) {
        const block = document.createElement("div");
        block.className = "message-row " + (error ? "error" : role);

        const bubble = document.createElement("div");
        bubble.className = "message " + (error ? "error" : role);
        block.appendChild(bubble);

        if (role === "user" || error) {
            bubble.appendChild(createMeta(formatTime(metadata?.timestamp)));
        }

        if (role !== "assistant" || error) {
            bubble.appendChild(document.createTextNode(text));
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
                bubble.appendChild(p);
            }

            const cleanCode = match[1].replace(/\r?\n$/, "");
            const wrapper = document.createElement("div");
            wrapper.className = "code-block";

            const toolbar = document.createElement("div");
            toolbar.className = "code-actions";

            const diffBtn = document.createElement("button");
            diffBtn.textContent = i18n.applyDiff || "Apply (Diff)";
            diffBtn.title = i18n.applyDiff || "Apply (Diff)";
            diffBtn.setAttribute("aria-label", i18n.applyDiff || "Apply (Diff)");
            diffBtn.onclick = () => vscode.postMessage({ type: "applyDiff", text: cleanCode });

            const insertBtn = document.createElement("button");
            insertBtn.className = "secondary";
            insertBtn.textContent = i18n.insert || "Insert";
            insertBtn.title = i18n.insertTitle || "Insert snippet at the cursor";
            insertBtn.setAttribute("aria-label", i18n.insertAria || "Insert code snippet");
            insertBtn.onclick = () => vscode.postMessage({ type: "insert", text: cleanCode });

            const pre = document.createElement("pre");
            pre.textContent = cleanCode;

            toolbar.append(diffBtn, insertBtn);
            wrapper.append(toolbar, pre);
            bubble.appendChild(wrapper);
            lastIndex = codePattern.lastIndex;
        }

        const remainingText = text.slice(lastIndex);
        if (remainingText.trim()) {
            const p = document.createElement("div");
            p.textContent = remainingText.trim();
            bubble.appendChild(p);
        }

        const footer = document.createElement("div");
        footer.className = "message-footer";
        footer.appendChild(createCopyButton(text));

        if (metadata?.model || metadata?.tokens !== undefined || metadata?.cost || metadata?.duration) {
            const details = [];
            if (metadata.timestamp) details.push(formatTime(metadata.timestamp));
            if (metadata.model) details.push(metadata.model);
            if (metadata.tokens !== undefined) details.push(`${metadata.tokens} ${i18n.tokens || "tokens"}`);
            if (metadata.cost) details.push(metadata.cost);
            if (metadata.duration) details.push(metadata.duration);
            footer.appendChild(createMeta(details.join(" · ")));
        }
        bubble.appendChild(footer);

        messages.appendChild(block);
        messages.scrollTop = messages.scrollHeight;
    }

    function stopLoadingIndicator() {
        if (loadingTimer) {
            clearInterval(loadingTimer);
            loadingTimer = null;
        }
        if (loadingStatusTimer) {
            clearTimeout(loadingStatusTimer);
            loadingStatusTimer = null;
        }
    }

    function startLoadingIndicator() {
        stopLoadingIndicator();
        loadingStartedAt = Date.now();
        loading.className = "loading";
        loading.innerHTML = `<span class="loading-dot"></span><span id="loadingStatus">${i18n.loadingAnswer || "Thinking"}</span><span id="loadingElapsed"></span>`;

        const elapsedEl = document.getElementById("loadingElapsed");
        const statusEl = document.getElementById("loadingStatus");
        loadingTimer = setInterval(() => {
            elapsedEl.textContent = ` · ${formatDuration(Date.now() - loadingStartedAt)}`;
        }, 1000);
        loadingStatusTimer = setTimeout(() => {
            statusEl.textContent = i18n.loadingAnswer || "Thinking";
            loadingStatusTimer = setTimeout(() => {
                statusEl.textContent = i18n.answering || "Responding";
            }, 2600);
        }, 1200);
    }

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
        resizeQuestion();
        syncSendState();
    }

    let isLoading = false;
    let isComposing = false;

    const isBlank = () => questionEl.value.trim().length === 0;

    function syncSendState() {
        if (isLoading) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = stopIcon;
            sendBtn.classList.add("stop");
            const stopLabel = i18n.stop || "Stop response";
            sendBtn.title = stopLabel;
            sendBtn.dataset.tooltip = stopLabel;
            sendBtn.setAttribute("aria-label", stopLabel);
            return;
        }
        sendBtn.innerHTML = sendIcon;
        sendBtn.classList.remove("stop");
        delete sendBtn.dataset.tooltip;
        sendBtn.title = i18n.send || "Send";
        sendBtn.setAttribute("aria-label", i18n.send || "Send");
        sendBtn.disabled = isBlank() || isLoading || isComposing;
    }

    const SLASH_COMMANDS = [
        { cmd: "/remember", desc: i18n.rememberDesc, instant: false },
        { cmd: "/rules", desc: i18n.rulesDesc, instant: false },
        { cmd: "/explain", desc: i18n.explainDesc, instant: false },
        { cmd: "/fix", desc: i18n.fixDesc, instant: false },
        { cmd: "/tests", desc: i18n.testsDesc, instant: false },
        { cmd: "/review", desc: i18n.reviewDesc, instant: false },
        { cmd: "/clear", desc: i18n.clearDesc, instant: false },
    ];

    let filteredCommands = [];
    let selectedCmdIndex = 0;

    function renderSlashMenu() {
        if (!filteredCommands.length) {
            slashMenu.hidden = true;
            return;
        }
        slashMenu.replaceChildren();
        filteredCommands.forEach((item, index) => {
            const row = document.createElement("div");
            row.className = "slash-item" + (index === selectedCmdIndex ? " active" : "");
            row.setAttribute("role", "option");

            const cmdSpan = document.createElement("span");
            cmdSpan.className = "slash-cmd";
            cmdSpan.textContent = item.cmd;

            const descSpan = document.createElement("span");
            descSpan.className = "slash-desc";
            descSpan.textContent = item.desc;

            row.append(cmdSpan, descSpan);
            row.onmousedown = (event) => {
                event.preventDefault();
                applySlashCommand(item);
            };
            slashMenu.appendChild(row);
        });
        slashMenu.hidden = false;
        const activeRow = slashMenu.querySelector(".slash-item.active");
        activeRow?.scrollIntoView({ block: "nearest" });
    }

    function applySlashCommand(item) {
        slashMenu.hidden = true;
        filteredCommands = [];
        questionEl.value = item.cmd + " ";
        resizeQuestion();
        questionEl.focus();
        syncSendState();
    }

    questionEl.addEventListener('input', () => {
        resizeQuestion();
        syncSendState();
        const val = questionEl.value;
        if (val.startsWith("/") && !val.includes(" ") && !val.includes("\n")) {
            const query = val.toLowerCase();
            filteredCommands = SLASH_COMMANDS.filter((command) => command.cmd.startsWith(query));
            selectedCmdIndex = 0;
            renderSlashMenu();
        } else {
            slashMenu.hidden = true;
            filteredCommands = [];
        }
    });
    questionEl.addEventListener('compositionstart', () => {
        isComposing = true;
        syncSendState();
    });
    questionEl.addEventListener('compositionend', () => {
        isComposing = false;
        resizeQuestion();
        syncSendState();
    });

    resizeQuestion();
    syncSendState(); // Send button disabled initially if blank

    document.getElementById("send").onclick = send;
    questionEl.addEventListener("keydown", (event) => {
        if (!slashMenu.hidden && filteredCommands.length > 0) {
            if (event.key === "ArrowDown") {
                event.preventDefault();
                selectedCmdIndex = (selectedCmdIndex + 1) % filteredCommands.length;
                renderSlashMenu();
                return;
            }
            if (event.key === "ArrowUp") {
                event.preventDefault();
                selectedCmdIndex = (selectedCmdIndex - 1 + filteredCommands.length) % filteredCommands.length;
                renderSlashMenu();
                return;
            }
            if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                applySlashCommand(filteredCommands[selectedCmdIndex]);
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                slashMenu.hidden = true;
                filteredCommands = [];
                return;
            }
        }
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            send();
        }
    });

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (message.type === "hydrate") {
            if (message.activeModel) {
                renderModels(models, message.activeModel);
            }
            renderSessions(message.sessions || [], message.activeSessionId || "");
            messages.replaceChildren();
            for (const historyMessage of message.messages || []) {
                if (historyMessage.role === "user" || historyMessage.role === "assistant") {
                    addMessage(historyMessage.role, historyMessage.content, false, historyMessage.metadata);
                }
            }
        }
        if (message.type === "history") {
            messages.replaceChildren();
            for (const historyMessage of message.messages || []) {
                if (historyMessage.role === "user" || historyMessage.role === "assistant") {
                    addMessage(historyMessage.role, historyMessage.content, false, historyMessage.metadata);
                }
            }
        }
        if (message.type === "loading") {
            isLoading = message.loading;
            if (message.loading) {
                loading.style.display = "flex";
                startLoadingIndicator();
            } else {
                stopLoadingIndicator();
                loading.style.display = "none";
            }
            syncSendState();
        }
        if (message.type === "message") {
            if (message.role === "assistant" && streamingAssistantRow) {
                streamingAssistantRow.remove();
                streamingAssistantRow = null;
            }
            addMessage(message.role, message.text, false, message.metadata);
        }
        if (message.type === "assistantChunk") {
            if (!streamingAssistantRow) {
                streamingAssistantRow = document.createElement("div");
                streamingAssistantRow.className = "message-row assistant";
                const bubble = document.createElement("div");
                bubble.className = "message assistant";
                bubble.innerHTML = `<div class="thinking-container"></div><div class="stream-text"></div>`;
                streamingAssistantRow.appendChild(bubble);
                messages.appendChild(streamingAssistantRow);
            }

            const container = streamingAssistantRow.querySelector(".thinking-container");
            const textEl = streamingAssistantRow.querySelector(".stream-text");
            const reasoningText = (message.reasoning || "").trim();

            if (reasoningText && !message.text) {
                const steps = reasoningText.split(/\n{2,}/).filter(Boolean);
                const currentStep = steps[steps.length - 1] || "";
                const getStepTitle = (step) => {
                    const firstLine = step.split(/\r?\n/, 1)[0].replace(/^[#*\-\s]+/, "").trim();
                    if (!firstLine) {
                        return i18n.thinkingTitle;
                    }

                    if (firstLine.length <= 60) {
                        return firstLine;
                    }

                    let title = "";
                    for (const word of firstLine.split(/\s+/)) {
                        const candidate = title ? `${title} ${word}` : word;
                        if (candidate.length > 59) {
                            break;
                        }
                        title = candidate;
                    }
                    return `${title || firstLine.slice(0, 59)}…`;
                };

                const titleElements = container.querySelectorAll(".thinking-step-title");
                steps.slice(0, -1).forEach((step, index) => {
                    let titleElement = titleElements[index];
                    if (!titleElement) {
                        titleElement = document.createElement("div");
                        titleElement.className = "thinking-step-title";
                        container.insertBefore(titleElement, container.querySelector(".thinking-box"));
                    }
                    titleElement.textContent = getStepTitle(step);
                });

                let titleElementsNow = container.querySelectorAll(".thinking-step-title");
                while (titleElementsNow.length > steps.length - 1) {
                    titleElementsNow[titleElementsNow.length - 1].remove();
                    titleElementsNow = container.querySelectorAll(".thinking-step-title");
                }

                let box = container.querySelector(".thinking-box");
                if (!box) {
                    box = document.createElement("details");
                    box.className = "thinking-box";
                    box.innerHTML = `<summary></summary><div class="thinking-body"></div>`;
                    container.appendChild(box);
                }

                box.querySelector("summary").textContent = getStepTitle(currentStep);
                const bodyEl = box.querySelector(".thinking-body");
                bodyEl.textContent = currentStep;
                bodyEl.scrollTop = bodyEl.scrollHeight;
            } else {
                container.replaceChildren();
            }

            textEl.textContent = message.text || "";
            messages.scrollTop = messages.scrollHeight;
        }
        if (message.type === "modelsUpdated") {
            models = message.models || [];
            renderModels(models, message.activeModel || "");
        }
        if (message.type === "configurationUpdated") {
            body.style.setProperty("--beget-chat-font-size", `${message.fontSize || 13}px`);
            body.style.setProperty("--beget-chat-font-family", message.fontFamily || "var(--vscode-font-family)");
        }
        if (message.type === "sessionsUpdated") {
            renderSessions(message.sessions || [], message.activeSessionId || "");
        }
        if (message.type === "modelSelected") {
            renderModels(models, message.code || "");
        }
        if (message.type === "reasoningEffortSelected") {
            reasoningEffortSelect.value =
                ["auto", "low", "medium", "high"].includes(message.effort)
                    ? message.effort
                    : "auto";
        }
        if (message.type === "error") {
            addMessage("assistant", message.text, true);
        }
        if (message.type === "attachmentsUpdated") {
            extraBadges.replaceChildren();
            for (const item of message.items || []) {
                const pill = document.createElement("div");
                pill.className = "ctx-pill";
                if (item.kind === "folder") {
                    const icon = document.createElement("span");
                    icon.textContent = "📁";
                    pill.appendChild(icon);
                } else {
                    const icon = document.createElement("span");
                    icon.className = `context-badge-icon file-icon file-icon-${getFileIconColor(item.label)}`;
                    icon.textContent = getFileIcon(item.label);
                    pill.appendChild(icon);
                }
                const label = document.createElement("span");
                label.textContent = item.label;
                pill.appendChild(label);
                const remove = document.createElement("button");
                remove.type = "button";
                remove.className = "ctx-remove";
                remove.textContent = "×";
                remove.title = i18n.removeAttachment || "Remove attachment";
                remove.setAttribute("aria-label", i18n.removeAttachment || "Remove attachment");
                remove.onclick = () => {
                    vscode.postMessage({ type: "removeAttachment", id: item.id });
                };
                pill.appendChild(remove);
                extraBadges.appendChild(pill);
            }
        }
        if (message.type === "contextUpdate") {
            const label = (message.label || "").trim();
            contextBadgeLabel.textContent = label;
            activeBadge.hidden = !label;
            const fileName = (message.fileName || label).trim();
            const extension = fileName.includes(".")
                ? fileName.split(".").pop().toLowerCase()
                : "";
            const fileTypes = {
                js: ["JS", "yellow"],
                jsx: ["JSX", "yellow"],
                mjs: ["MJS", "yellow"],
                cjs: ["CJS", "yellow"],
                ts: ["TS", "blue"],
                tsx: ["TSX", "blue"],
                css: ["CSS", "purple"],
                scss: ["SCSS", "pink"],
                sass: ["SASS", "pink"],
                less: ["LESS", "purple"],
                html: ["HTML", "orange"],
                htm: ["HTML", "orange"],
                json: ["{}", "yellow"],
                md: ["MD", "gray"],
                py: ["PY", "green"],
                rb: ["RB", "red"],
                php: ["PHP", "indigo"],
                java: ["JAVA", "red"],
                c: ["C", "blue"],
                h: ["H", "blue"],
                cpp: ["C++", "blue"],
                cs: ["C#", "green"],
                go: ["GO", "cyan"],
                rs: ["RS", "orange"],
                swift: ["SWIFT", "orange"],
                kt: ["KT", "purple"],
                sh: ["SH", "green"],
                bash: ["SH", "green"],
                zsh: ["SH", "green"],
                sql: ["SQL", "cyan"],
                vue: ["VUE", "green"],
                svelte: ["SV", "orange"],
                xml: ["XML", "orange"],
                yaml: ["YML", "red"],
                yml: ["YML", "red"],
                toml: ["TOML", "orange"],
            };
            const [iconText, color] = fileTypes[extension] || [extension ? extension.toUpperCase().slice(0, 4) : "FILE", "gray"];
            contextBadgeIcon.textContent = iconText;
            contextBadgeIcon.className = `context-badge-icon file-icon file-icon-${color}`;
        }
    });
    vscode.postMessage({ type: "ready" });
})();
