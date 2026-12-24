(function () {
    const core = window.BegetChat;

    function initRenderer(deps) {
        const { elements, core: c, callbacks } = deps;
        const { MESSAGE_TYPES, resolveLocale, postMessage, t } = c;
        const { COPY_FEEDBACK_MS } = c.constants;
        const {
            messages,
            pendingEditsPanel,
            pendingEditsToggle,
            pendingEditsChevron,
            pendingEditsTitle,
            pendingEditsList,
            applyAllEditsBtn,
            discardAllEditsBtn,
            composerActionBar,
        } = elements;
        const { scrollToBottomIfNear, scrollChatToBottom } = callbacks;

        let lastPendingEditsStats = { filesCount: 0, addedLines: 0, removedLines: 0 };
        let streamingAssistantRow = null;
        let timeFormatter = null;
        let timeFormatterLocale = "";

        function renderPendingEdits(message) {
            const files = Array.isArray(message.files) ? message.files : [];
            const filesCount = Number.isFinite(message.filesCount) ? message.filesCount : files.length;
            const addedLines = Number.isFinite(message.addedLines) ? message.addedLines : 0;
            const removedLines = Number.isFinite(message.removedLines) ? message.removedLines : 0;
            lastPendingEditsStats = { filesCount, addedLines, removedLines };
            pendingEditsPanel.hidden = filesCount === 0;
            pendingEditsTitle.textContent = `${t("editedFilesSummary", "Changed files")}: ${filesCount} (+${addedLines} -${removedLines})`;
            if (filesCount > 0) {
                pendingEditsList.classList.add("collapsed");
                pendingEditsToggle.setAttribute("aria-expanded", "false");
                pendingEditsChevron.textContent = "▸";
            }
            pendingEditsList.replaceChildren();
            for (const file of files) {
                const relPath = String(file.relPath || "");
                if (!relPath) continue;
                const row = document.createElement("div");
                row.className = "pending-edit-row";

                const name = document.createElement("button");
                name.type = "button";
                name.className = "pending-edit-name";
                name.title = relPath;
                name.textContent = relPath;
                name.addEventListener("click", () =>
                    postMessage({ type: MESSAGE_TYPES.previewPendingEdit, relPath }),
                );

                const counts = document.createElement("span");
                counts.className = "pending-edit-counts";
                counts.textContent = `+${Number(file.addedLines) || 0} -${Number(file.removedLines) || 0}`;

                const apply = document.createElement("button");
                apply.type = "button";
                apply.className = "pending-edit-icon apply";
                const saveLabel = t("saveEditedFile", "Save this file");
                apply.title = saveLabel;
                apply.setAttribute("aria-label", saveLabel);
                apply.textContent = "✓";
                apply.addEventListener("click", () =>
                    postMessage({ type: MESSAGE_TYPES.applyPendingEdit, relPath }),
                );
                const discard = document.createElement("button");
                discard.type = "button";
                discard.className = "pending-edit-icon";
                const revertLabel = t("revertEditedFile", "Revert this file");
                discard.title = revertLabel;
                discard.setAttribute("aria-label", revertLabel);
                discard.textContent = "↩";
                discard.addEventListener("click", () =>
                    postMessage({ type: MESSAGE_TYPES.discardPendingEdit, relPath }),
                );
                row.append(name, counts, apply, discard);
                pendingEditsList.appendChild(row);
            }
        }

        pendingEditsToggle.addEventListener("click", () => {
            const collapsed = pendingEditsList.classList.toggle("collapsed");
            pendingEditsToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
            pendingEditsChevron.textContent = collapsed ? "▸" : "▾";
        });
        applyAllEditsBtn.addEventListener("click", () =>
            postMessage({ type: MESSAGE_TYPES.applyAllEdits }),
        );
        discardAllEditsBtn.addEventListener("click", () =>
            postMessage({ type: MESSAGE_TYPES.discardAllEdits }),
        );

        function formatTime(value) {
            const date = value ? new Date(value) : new Date();
            if (Number.isNaN(date.getTime())) return "—";
            const numberLocale = resolveLocale();
            if (!timeFormatter || timeFormatterLocale !== numberLocale) {
                timeFormatterLocale = numberLocale;
                try {
                    timeFormatter = new Intl.DateTimeFormat(numberLocale, { hour: "2-digit", minute: "2-digit" });
                } catch {
                    timeFormatterLocale = "en-US";
                    timeFormatter = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" });
                }
            }
            return timeFormatter.format(date);
        }

        // Keep in sync with splitDurationSeconds in src/config/localizationPure.ts
        function formatDuration(milliseconds) {
            const numericValue = Number(milliseconds);
            const safeMilliseconds = Number.isFinite(numericValue) ? numericValue : 0;
            const totalSeconds = Math.max(0, Math.round(safeMilliseconds / 1000));
            const hours = Math.floor(totalSeconds / 3600);
            const minutes = Math.floor((totalSeconds % 3600) / 60);
            const seconds = totalSeconds % 60;
            const parts = [];
            if (hours > 0) parts.push(`${hours} ${t("hours", "h")}`);
            if (minutes > 0) parts.push(`${minutes} ${t("minutes", "min")}`);
            if (seconds > 0 || parts.length === 0) parts.push(`${seconds} ${t("seconds", "s")}`);
            return parts.join(" ");
        }

        function createMeta(value) {
            const meta = document.createElement("div");
            meta.className = "message-meta";
            meta.textContent = value;
            return meta;
        }

        const FILE_META = {
            js: { icon: "JS", color: "yellow" }, jsx: { icon: "JSX", color: "yellow" },
            mjs: { icon: "MJS", color: "yellow" }, cjs: { icon: "CJS", color: "yellow" },
            ts: { icon: "TS", color: "blue" }, tsx: { icon: "TSX", color: "blue" },
            c: { icon: "C", color: "blue" }, h: { icon: "H", color: "blue" },
            cpp: { icon: "C++", color: "blue" }, css: { icon: "CSS", color: "purple" },
            less: { icon: "LESS", color: "purple" }, kt: { icon: "KT", color: "purple" },
            scss: { icon: "SCSS", color: "pink" }, sass: { icon: "SASS", color: "pink" },
            html: { icon: "HTML", color: "orange" }, htm: { icon: "HTML", color: "orange" },
            rs: { icon: "RS", color: "orange" }, swift: { icon: "SWIFT", color: "orange" },
            go: { icon: "GO", color: "cyan" }, sql: { icon: "SQL", color: "cyan" },
            py: { icon: "PY", color: "green" }, cs: { icon: "C#", color: "green" },
            sh: { icon: "SH", color: "green" }, bash: { icon: "SH", color: "green" },
            zsh: { icon: "SH", color: "green" }, vue: { icon: "VUE", color: "green" },
            svelte: { icon: "SV", color: "orange" }, rb: { icon: "RB", color: "red" },
            java: { icon: "JAVA", color: "red" }, php: { icon: "PHP", color: "indigo" },
            json: { icon: "{}", color: "gray" }, md: { icon: "MD", color: "gray" },
            xml: { icon: "XML", color: "gray" }, yaml: { icon: "YML", color: "red" },
            yml: { icon: "YML", color: "red" }, toml: { icon: "TOML", color: "gray" },
        };

        function getFileMeta(fileName) {
            if (typeof fileName !== "string" || !fileName.trim()) return { icon: "FILE", color: "gray" };
            const normalizedName = fileName.trim();
            const dotIndex = normalizedName.lastIndexOf(".");
            const extension = dotIndex > 0 && dotIndex < normalizedName.length - 1
                ? normalizedName.slice(dotIndex + 1).toLowerCase() : "";
            return FILE_META[extension] || {
                icon: extension ? extension.toUpperCase().slice(0, 3) : "FILE",
                color: "gray",
            };
        }
        function getFileIcon(fileName) { return getFileMeta(fileName).icon; }
        function getFileIconColor(fileName) { return getFileMeta(fileName).color; }

        // Glyph kinds are rendered by CSS masks defined in chat.css (.file-glyph-*)
        const FILE_GLYPH_GROUPS = {
            code: [
                "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "c", "h", "cpp", "hpp", "cc",
                "cs", "java", "kt", "kts", "swift", "go", "rs", "py", "rb", "php", "vue", "svelte",
                "dart", "scala", "lua", "pl", "r", "ex", "exs", "erl", "hs",
            ],
            markup: ["html", "htm", "xhtml", "xml", "svg", "vue", "astro"],
            style: ["css", "scss", "sass", "less", "styl"],
            data: ["json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "conf", "env", "csv", "tsv"],
            markdown: ["md", "mdx", "markdown", "rst", "txt", "log"],
            shell: ["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "dockerfile", "makefile"],
            image: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "avif"],
            archive: ["zip", "gz", "tgz", "tar", "rar", "7z", "bz2", "xz"],
            doc: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "rtf"],
        };
        const FILE_GLYPHS = (() => {
            const map = Object.create(null);
            for (const [kind, extensions] of Object.entries(FILE_GLYPH_GROUPS)) {
                for (const extension of extensions) if (!map[extension]) map[extension] = kind;
            }
            return map;
        })();

        function getFileExtension(fileName) {
            if (typeof fileName !== "string" || !fileName.trim()) return "";
            const normalizedName = fileName.trim();
            const dotIndex = normalizedName.lastIndexOf(".");
            return dotIndex > 0 && dotIndex < normalizedName.length - 1
                ? normalizedName.slice(dotIndex + 1).toLowerCase()
                : "";
        }

        function getFileGlyph(fileName) {
            return FILE_GLYPHS[getFileExtension(fileName)] || "file";
        }

        // Full class list for a badge icon: glyph shape + tint, keeping the letter fallback
        function getFileIconClass(fileName) {
            const classes = ["context-badge-icon"];
            const glyph = getFileGlyph(fileName);
            if (glyph !== "file") classes.push("file-glyph", `file-glyph-${glyph}`);
            classes.push(`file-icon-${getFileIconColor(fileName)}`);
            return classes.join(" ");
        }

        function getFolderIconClass() {
            return "context-badge-icon file-glyph file-glyph-folder file-icon-yellow";
        }

        async function copyText(button, text) {
            try {
                await navigator.clipboard.writeText(text);
            } catch {
                const textarea = document.createElement("textarea");
                textarea.value = text;
                textarea.style.position = "fixed";
                textarea.style.left = "-9999px";
                textarea.setAttribute("aria-hidden", "true");
                const activeElement = document.activeElement;
                const selection = window.getSelection();
                const ranges = [];
                if (selection) for (let index = 0; index < selection.rangeCount; index++) ranges.push(selection.getRangeAt(index).cloneRange());
                document.body.appendChild(textarea);
                try {
                    textarea.select();
                    document.execCommand("copy");
                } finally {
                    textarea.remove();
                    if (selection) {
                        selection.removeAllRanges();
                        for (const range of ranges) selection.addRange(range);
                    }
                    if (activeElement instanceof HTMLElement) activeElement.focus();
                }
            }
            button.classList.add("copied");
            button.title = t("copied", "Copied");
            button.setAttribute("aria-label", t("copied", "Copied"));
            if (button.dataset.copyTimer) clearTimeout(Number(button.dataset.copyTimer));
            button.dataset.copyTimer = String(setTimeout(() => {
                button.classList.remove("copied");
                const labelKey = button.dataset.copyLabelKey || "copy";
                const fallbackLabel = button.dataset.copyFallbackLabel || "Copy answer";
                button.title = t(labelKey, fallbackLabel);
                button.setAttribute("aria-label", t(labelKey, fallbackLabel));
                delete button.dataset.copyTimer;
            }, COPY_FEEDBACK_MS));
        }

        function createCopyButton(text, labelKey = "copy", fallbackLabel = "Copy answer") {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "copy-btn";
            button.dataset.copyLabelKey = labelKey;
            button.dataset.copyFallbackLabel = fallbackLabel;
            button.title = t(labelKey, fallbackLabel);
            button.setAttribute("aria-label", t(labelKey, fallbackLabel));
            button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M4 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1z"/></svg>`;
            button.addEventListener("click", () => void copyText(button, text));
            return button;
        }

        function appendInlineMarkdown(parent, text) {
            const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
            let cursor = 0;
            let match;
            while ((match = pattern.exec(text)) !== null) {
                if (match.index > cursor) parent.appendChild(document.createTextNode(text.slice(cursor, match.index)));
                const token = match[0];
                if (token.startsWith("**")) {
                    const strong = document.createElement("strong");
                    strong.textContent = token.slice(2, -2);
                    parent.appendChild(strong);
                } else if (token.startsWith("`")) {
                    const code = document.createElement("code");
                    code.textContent = token.slice(1, -1);
                    parent.appendChild(code);
                } else {
                    const link = document.createElement("a");
                    link.textContent = match[2];
                    link.href = match[3];
                    link.target = "_blank";
                    link.rel = "noopener noreferrer";
                    parent.appendChild(link);
                }
                cursor = pattern.lastIndex;
            }
            if (cursor < text.length) parent.appendChild(document.createTextNode(text.slice(cursor)));
        }

        function renderMarkdownProse(container, text) {
            const lines = text.trim().split(/\r?\n/);
            let list = null;
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) { list = null; continue; }
                const heading = line.match(/^#{1,3}\s+(.*)$/);
                if (heading) {
                    const level = Math.min(3, rawLine.match(/^#+/)?.[0].length || 1);
                    const element = document.createElement(`h${level}`);
                    appendInlineMarkdown(element, heading[1]);
                    container.appendChild(element);
                    list = null;
                    continue;
                }
                const unordered = line.match(/^[-*]\s+(.*)$/);
                if (unordered) {
                    if (!list || list.tagName !== "UL") { list = document.createElement("ul"); container.appendChild(list); }
                    const item = document.createElement("li");
                    appendInlineMarkdown(item, unordered[1]);
                    list.appendChild(item);
                    continue;
                }
                const ordered = line.match(/^(\d+)[.)]\s+(.*)$/);
                if (ordered) {
                    if (!list || list.tagName !== "OL") { list = document.createElement("ol"); container.appendChild(list); }
                    const item = document.createElement("li");
                    appendInlineMarkdown(item, ordered[2]);
                    list.appendChild(item);
                    continue;
                }
                list = null;
                const paragraph = document.createElement("div");
                appendInlineMarkdown(paragraph, line);
                container.appendChild(paragraph);
            }
        }

        function addMessage(role, text, error, metadata) {
            const block = document.createElement("div");
            block.className = "message-row " + (error ? "error" : role);
            const bubble = document.createElement("div");
            bubble.className = "message " + (error ? "error" : role);
            block.appendChild(bubble);
            if (role === "user" || error) bubble.appendChild(createMeta(formatTime(metadata?.timestamp)));
            if (role !== "assistant" || error) {
                bubble.appendChild(document.createTextNode(text));
                messages.appendChild(block);
                scrollToBottomIfNear();
                return;
            }
            const codePattern = /(```|~~~)[^\r\n]*\r?\n([\s\S]*?)\r?\n\1/g;
            let lastIndex = 0;
            let match;
            while ((match = codePattern.exec(text)) !== null) {
                const prose = text.slice(lastIndex, match.index);
                if (prose.trim()) renderMarkdownProse(bubble, prose);
                const cleanCode = match[2].replace(/\r?\n$/, "");
                const wrapper = document.createElement("div");
                wrapper.className = "code-block";
                const toolbar = document.createElement("div");
                toolbar.className = "code-actions";
                const pre = document.createElement("pre");
                pre.textContent = cleanCode;
                toolbar.appendChild(createCopyButton(cleanCode, "copyCode", "Copy code"));
                wrapper.append(toolbar, pre);
                bubble.appendChild(wrapper);
                lastIndex = codePattern.lastIndex;
            }
            const remainingText = text.slice(lastIndex);
            if (remainingText.trim()) renderMarkdownProse(bubble, remainingText);
            if (metadata?.mode === "agent" && metadata.editedFiles?.filesCount > 0) {
                const editedFiles = document.createElement("div");
                editedFiles.className = "edited-files-summary";
                const filesCount = Number(metadata.editedFiles.filesCount) || 0;
                const addedLines = Number(metadata.editedFiles.addedLines) || 0;
                const removedLines = Number(metadata.editedFiles.removedLines) || 0;
                editedFiles.textContent = `${t("editedFilesSummary", "Changed files")}: ${filesCount} (+${addedLines} -${removedLines})`;
                bubble.appendChild(editedFiles);
            }
            const footer = document.createElement("div");
            footer.className = "message-footer";
            footer.appendChild(createCopyButton(text));
            if (metadata?.model || metadata?.tokens !== undefined || metadata?.cost !== undefined || metadata?.duration) {
                const details = [];
                if (metadata.timestamp) details.push(formatTime(metadata.timestamp));
                if (metadata.model) details.push(metadata.model);
                if (metadata.tokens !== undefined) details.push(`${metadata.tokens} ${t("tokens", "tokens")}`);
                if (metadata.promptTokens !== undefined || metadata.completionTokens !== undefined || metadata.cachedTokens !== undefined) {
                    details.push(`in ${Number(metadata.promptTokens) || 0} · out ${Number(metadata.completionTokens) || 0} · cached ${Number(metadata.cachedTokens) || 0}`);
                }
                if (typeof metadata.cost === "string" && metadata.cost.trim()) details.push(metadata.cost);
                if (metadata.duration) details.push(metadata.duration);
                footer.appendChild(createMeta(details.join(" · ")));
            }
            bubble.appendChild(footer);
            messages.appendChild(block);
            scrollToBottomIfNear();
        }

        function clearStreamingAssistant() {
            if (streamingAssistantRow) {
                streamingAssistantRow.remove();
                streamingAssistantRow = null;
            }
        }

        function updateStreamingAssistantChunk(message) {
            if (!streamingAssistantRow) {
                streamingAssistantRow = document.createElement("div");
                streamingAssistantRow.className = "message-row assistant";
                const bubble = document.createElement("div");
                bubble.className = "message assistant";
                bubble.innerHTML = `<div class="thinking-container"></div><div class="stream-text"></div>`;
                streamingAssistantRow.appendChild(bubble);
                messages.appendChild(streamingAssistantRow);
                scrollChatToBottom();
            }
            const container = streamingAssistantRow.querySelector(".thinking-container");
            const textEl = streamingAssistantRow.querySelector(".stream-text");
            const reasoningText = (message.reasoning || "").trim();
            if (reasoningText && !message.text) {
                const steps = reasoningText.split(/\n{2,}/).filter(Boolean);
                const currentStep = steps[steps.length - 1] || "";
                const getStepTitle = (step) => {
                    const firstLine = step.split(/\r?\n/, 1)[0].replace(/^[#*\-\s]+/, "").trim();
                    if (!firstLine) return t("thinkingTitle", "Thinking");
                    if (firstLine.length <= 60) return firstLine;
                    let title = "";
                    for (const word of firstLine.split(/\s+/)) {
                        const candidate = title ? `${title} ${word}` : word;
                        if (candidate.length > 59) break;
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
            scrollChatToBottom();
        }

        function appendToolPermissionCard(message) {
            if (!composerActionBar) return null;
            composerActionBar.replaceChildren();
            const card = document.createElement("div");
            card.className = "tool-permission-card";
            card.dataset.requestId = String(message.requestId || "");
            const title = document.createElement("div");
            title.className = "tool-permission-title";
            title.textContent = `${t("permissionTitle", "Permission")}: ${String(message.name || "")}`;
            const detail = document.createElement("div");
            detail.className = "tool-permission-detail";
            if (message.name === "request_budget_increase") {
                let budgetDetail = "";
                try {
                    const args = JSON.parse(String(message.arguments || "{}"));
                    budgetDetail = `${t("budgetIncreaseDetail", "Increase by")} +${Number(args.additionalIterations) || 0} ${t("budgetIncreaseIterations", "iterations")} ${t("and", "and")} +${Number(args.additionalResponseTokens) || 0} ${t("budgetIncreaseTokens", "tokens")}`;
                    if (typeof args.reason === "string" && args.reason.trim()) budgetDetail += `\n${args.reason.trim()}`;
                } catch {
                    budgetDetail = t("budgetIncreaseFallback", "Increase limits to complete the agent task");
                }
                detail.textContent = budgetDetail;
            } else if (message.name === "propose_edit" || message.name === "read_file") {
                let args = {};
                try {
                    args = JSON.parse(String(message.arguments || "{}"));
                } catch {
                    args = {};
                }
                let pathDetail = String(message.path || "");
                if (typeof args.reason === "string" && args.reason.trim()) {
                    const reason = args.reason.trim();
                    const reasonLabel = reason === "create"
                        ? t("permissionReasonCreate", "Creating a new file")
                        : reason;
                    pathDetail += `\n${t("permissionReasonLabel", "Reason")}: ${reasonLabel}`;
                }
                detail.textContent = pathDetail;
            } else {
                detail.textContent = String(message.path || "");
            }
            const actions = document.createElement("div");
            actions.className = "tool-permission-actions";
            const addButton = (label, decision) => {
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = label;
                button.addEventListener("click", () => {
                    postMessage({ type: MESSAGE_TYPES.toolPermissionResponse, requestId: String(message.requestId || ""), decision });
                    clearToolPermissionCards(card);
                });
                actions.appendChild(button);
            };
            addButton(t("allowOnce", "Allow"), "allow");
            if (message.name !== "request_budget_increase") {
                addButton(t("allowAll", "Allow all in this chat"), "allow_all");
            }
            addButton(t("deny", "Deny"), "deny");
            card.append(title, detail);
            if (message.name === "propose_edit" || message.name === "read_file") {
                let args = {};
                try {
                    args = JSON.parse(String(message.arguments || "{}"));
                } catch {
                    args = {};
                }
                if (typeof args.diff === "string" && args.diff.trim()) {
                    const diff = document.createElement("pre");
                    diff.className = "tool-permission-diff";
                    diff.textContent = args.diff;
                    card.appendChild(diff);
                }
            }
            card.append(actions);
            composerActionBar.appendChild(card);
            composerActionBar.hidden = false;
            scrollChatToBottom();
            return card;
        }

        function clearToolPermissionCards(card) {
            if (card) card.remove();
            if (!composerActionBar?.querySelector(".tool-permission-card")) {
                composerActionBar.hidden = true;
                composerActionBar.replaceChildren();
            }
        }

        function clearAllToolPermissionCards() {
            if (!composerActionBar) return;
            composerActionBar.replaceChildren();
            composerActionBar.hidden = true;
        }

        function updatePendingEditsLabels() {
            pendingEditsTitle.textContent =
                `${t("editedFilesSummary", "Changed files")}: ${lastPendingEditsStats.filesCount} ` +
                `(+${lastPendingEditsStats.addedLines} -${lastPendingEditsStats.removedLines})`;
        }

        return {
            renderPendingEdits,
            getPendingEditsStats: () => lastPendingEditsStats,
            updatePendingEditsLabels,
            addMessage,
            formatTime,
            formatDuration,
            createMeta,
            FILE_META,
            getFileMeta,
            getFileIcon,
            getFileIconColor,
            getFileGlyph,
            getFileIconClass,
            getFolderIconClass,
            copyText,
            createCopyButton,
            appendInlineMarkdown,
            renderMarkdownProse,
            updateStreamingAssistant: updateStreamingAssistantChunk,
            clearStreamingAssistant,
            renderToolPermissionCard: appendToolPermissionCard,
            clearToolPermissionCards,
            clearAllToolPermissionCards,
        };
    }

    window.BegetChat = Object.assign(core || {}, { initRenderer });
})();
