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
        const { scrollToBottomIfNear, scrollChatToBottom, onStreamingAssistantCreated } = callbacks;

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

        // Collapsed step headers stay readable because a short hint is pulled out
        // of the raw tool arguments (file path, query, glob, command).
        const AGENT_STEP_HINT_MAX_CHARS = 80;
        const AGENT_STEP_HINT_KEYS = [
            "path",
            "relPath",
            "file",
            "targetFile",
            "glob",
            "pattern",
            "query",
            "url",
            "command",
        ];

        // Keys whose value is a workspace path: the collapsed header shows the
        // last segment only, the hover title keeps the full path.
        const AGENT_STEP_PATH_KEYS = new Set(["path", "relPath", "file", "targetFile"]);

        function shortenStepHint(value) {
            const text = String(value || "").trim();
            if (text.length <= AGENT_STEP_HINT_MAX_CHARS) return text;
            return `${text.slice(0, AGENT_STEP_HINT_MAX_CHARS - 1)}…`;
        }

        // A read_file call may address a whole file, an explicit [startLine, endLine]
        // pair or a "path:12-30" suffix. Only the resolved file path, the line range
        // and the display name are needed by the header, so the parse is kept here.
        function resolveReadFileTarget(args) {
            const text = typeof args === "string" ? args.trim() : "";
            if (!text) return null;
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch {
                return null;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
            const rawPath = typeof parsed.path === "string" ? parsed.path.trim() : "";
            if (!rawPath) return null;
            let path = rawPath;
            let startLine = typeof parsed.startLine === "number" ? Math.floor(parsed.startLine) : undefined;
            let endLine = typeof parsed.endLine === "number" ? Math.floor(parsed.endLine) : undefined;
            // An inline "path:start-end" suffix is the alternative notation; explicit
            // argument fields win over it when both are present.
            const suffix = rawPath.match(/^(.*?):(\d+)(?:-(\d+))?$/);
            if (suffix && suffix[1]) {
                path = suffix[1];
                if (startLine === undefined) startLine = Number.parseInt(suffix[2], 10);
                if (endLine === undefined) endLine = Number.parseInt(suffix[3] || suffix[2], 10);
            }
            if (startLine !== undefined && startLine < 1) startLine = undefined;
            if (endLine !== undefined && endLine < 1) endLine = undefined;
            return { path, startLine, endLine };
        }

        // The full target keeps the "path:start-end" notation used by tool calls, so
        // it can be copied straight back into a follow up call.
        function formatReadFileTarget(target) {
            if (!target) return "";
            const start = target.startLine;
            const end = target.endLine;
            if (start === undefined && end === undefined) return target.path;
            if (start !== undefined && start === end) return `${target.path}:${start}`;
            return `${target.path}:${start ?? 1}-${end ?? ""}`;
        }

        // Only the last path segment is shown in the collapsed header: the
        // workspace path is long and repeated, so it moves into the hover title.
        function fileNameOf(path) {
            const text = String(path || "");
            return text.split(/[\\/]/).pop() || text;
        }

        // The collapsed header shows the file name only: the workspace path is long
        // and repeated, so it moves into the hover title and the "Command" block.
        function formatReadFileHint(target) {
            const name = fileNameOf(target.path);
            const start = target.startLine;
            const end = target.endLine;
            if (start === undefined && end === undefined) return name;
            const from = start ?? 1;
            if (end === undefined || end === from) return `${name} ${from}`;
            return `${name} ${from} ... ${end}`;
        }

        // propose_edit has three shapes: a whole file rewrite (content), an
        // appended block (append) and a fragment replacement (oldText/newText).
        // The header names the shape only, so a long diff never leaks into the
        // collapsed step list.
        function resolveProposeEditTarget(args) {
            const text = typeof args === "string" ? args.trim() : "";
            if (!text) return null;
            let parsed = null;
            try {
                parsed = JSON.parse(text);
            } catch {
                // A truncated payload still carries the shape of the call: the key
                // names are enough, so the mode and the path are read with a regex.
            }
            let path = "";
            let hasOldText = false;
            let hasAppend = false;
            let hasContent = false;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                path = typeof parsed.path === "string" ? parsed.path.trim() : "";
                hasOldText = typeof parsed.oldText === "string" && parsed.oldText.length > 0;
                hasAppend = typeof parsed.append === "string" && parsed.append.length > 0;
                hasContent = typeof parsed.content === "string" && parsed.content.length > 0;
            } else {
                const pathMatch = text.match(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/);
                if (pathMatch) path = pathMatch[1].replace(/\\(.)/g, "$1").trim();
                hasOldText = /"oldText"\s*:/.test(text);
                hasAppend = /"append"\s*:/.test(text);
                hasContent = /"content"\s*:/.test(text);
            }
            const mode = hasOldText ? "replace" : hasAppend ? "append" : hasContent ? "full" : "";
            if (!path && !mode) return null;
            return { path, mode };
        }

        // The mode label is a fixed short caption ("OldText -> NewText", "Full"),
        // never the snippet itself, so repeated edits of one file stay readable.
        const PROPOSE_EDIT_MODE_KEYS = {
            replace: ["toolHintEditReplace", "OldText -> NewText"],
            append: ["toolHintEditAppend", "Append"],
            full: ["toolHintEditFull", "Full"],
        };

        function formatProposeEditHint(target) {
            const modeKeys = PROPOSE_EDIT_MODE_KEYS[target.mode];
            const mode = modeKeys ? t(...modeKeys) : "";
            const name = fileNameOf(target.path);
            if (!mode) return name;
            return name ? `${name} ${mode}` : mode;
        }

        // Whitelisted argument keys win; anything else falls back to the first
        // line of the raw payload, which covers non JSON tool arguments.
        // Returns both the short label and the full value used as hover title.
        function extractStepHint(args) {
            const text = typeof args === "string" ? args.trim() : "";
            if (!text) return { text: "", title: "" };
            try {
                const parsed = JSON.parse(text);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    for (const key of AGENT_STEP_HINT_KEYS) {
                        const candidate = parsed[key];
                        if (typeof candidate === "string" && candidate.trim()) {
                            const value = candidate.trim();
                            // A workspace path is long and repeated, so the collapsed
                            // header keeps the last segment only while the hover title
                            // keeps the path intact.
                            const short = AGENT_STEP_PATH_KEYS.has(key)
                                ? shortenStepHint(fileNameOf(value))
                                : shortenStepHint(value);
                            return { text: short, title: value };
                        }
                    }
                    // Structured arguments without a known target (for example a
                    // project-wide get_diagnostics) have no useful hint: rendering
                    // the raw JSON would only add noise to the collapsed header.
                    return { text: "", title: "" };
                }
            } catch {
                // Not JSON: the first line of the payload is the best hint.
            }
            const firstLine = text.split(/\r?\n/, 1)[0];
            return { text: shortenStepHint(firstLine), title: firstLine };
        }

        // Only the newest steps are expanded by default: long transcripts stay
        // readable and the older steps remain one click away.
        const AGENT_STEPS_VISIBLE_MAX = 20;

        // Human readable titles for the tools the agent uses: the raw tool name is
        // an implementation detail, so the header leads with a localized action.
        const AGENT_TOOL_LABELS = {
            read_file: ["toolReadFile", "Reading file"],
            propose_edit: ["toolProposeEdit", "Editing file"],
            get_diagnostics: ["toolGetDiagnostics", "Checking diagnostics"],
            list_files: ["toolListFiles", "Listing files"],
            search_text: ["toolSearchText", "Searching text"],
            request_budget_increase: ["toolRequestBudgetIncrease", "Requesting budget"],
            run_command: ["toolRunCommand", "Running command"],
        };

        function resolveToolLabel(toolName) {
            const name = String(toolName || "");
            const keys = AGENT_TOOL_LABELS[name];
            if (!keys) return { label: name, localized: false };
            return { label: t(...keys), localized: true };
        }

        const AGENT_STEP_STATUS_KEYS = {
            running: ["agentStepRunning", "Running"],
            ok: ["agentStepOk", "Done"],
            error: ["agentStepError", "Failed"],
        };

        const AGENT_STEP_STATUS_ICONS = {
            running: "…",
            ok: "✓",
            error: "✗",
        };

        function createStepRow(step) {
            if (!step || typeof step !== "object") return null;
            const status = step.status === "ok" || step.status === "error" ? step.status : "running";
            // Every step is a collapsible block: only the ones that still matter
            // (running or failed) start expanded, finished steps stay compact.
            const row = document.createElement("details");
            row.className = `agent-step ${status}`;
            row.open = status !== "ok";
            const header = document.createElement("summary");
            header.className = "agent-step-header";
            const title = document.createElement("span");
            title.className = "agent-step-title";
            const tool = resolveToolLabel(step.name);
            const name = document.createElement("span");
            name.className = "agent-step-name";
            name.textContent = tool.label;
            title.appendChild(name);
            // A repeated call id is a retry: the step is reopened in place and the
            // header says so, so retries cost no extra slot of the step budget.
            const attempt = Number(step.attempt);
            if (Number.isFinite(attempt) && attempt > 1) {
                const retry = document.createElement("span");
                retry.className = "agent-step-retry";
                retry.textContent = `${t("agentStepRetry", "Retry")} #${attempt}`;
                title.appendChild(retry);
            }
            // Text only: the hint comes from tool arguments, never from markup.
            const genericHint = extractStepHint(step.args);
            let hintText = genericHint.text;
            let hintTitle = genericHint.title;
            // read_file narrows the hint down to the file name plus the line range;
            // the full workspace path is the hover title of that same hint.
            const readFileTarget =
                String(step.name || "") === "read_file" ? resolveReadFileTarget(step.args) : null;
            if (readFileTarget) {
                hintText = formatReadFileHint(readFileTarget);
                hintTitle = formatReadFileTarget(readFileTarget);
            }
            // propose_edit hides both the snippet and the workspace path: the header
            // names the file and the edit shape, the full path stays in the title.
            const editTarget =
                String(step.name || "") === "propose_edit" ? resolveProposeEditTarget(step.args) : null;
            if (editTarget) {
                hintText = formatProposeEditHint(editTarget);
                hintTitle = editTarget.path ? `${editTarget.path} ${hintText}`.trim() : hintText;
            }
            // A diagnostics run without a path checks the whole project, so the
            // collapsed header says so instead of staying empty.
            if (!hintText && String(step.name || "") === "get_diagnostics") {
                hintText = t("toolHintWorkspace", "whole project");
                hintTitle = hintText;
            }
            if (hintText) {
                const hint = document.createElement("span");
                hint.className = "agent-step-hint";
                hint.textContent = hintText;
                hint.title = hintTitle;
                title.appendChild(hint);
            }
            const statusLabel = document.createElement("span");
            statusLabel.className = "agent-step-status";
            // The icon is decorative: the localized label keeps the meaning and
            // the icon is hidden from assistive technology.
            const statusIcon = document.createElement("span");
            statusIcon.className = "agent-step-status-icon";
            statusIcon.setAttribute("aria-hidden", "true");
            statusIcon.textContent = AGENT_STEP_STATUS_ICONS[status];
            const statusText = document.createElement("span");
            statusText.className = "agent-step-status-text";
            statusText.textContent = t(...AGENT_STEP_STATUS_KEYS[status]);
            statusLabel.append(statusIcon, statusText);
            const meta = document.createElement("span");
            meta.className = "agent-step-meta";
            // Duration is rendered only for finished steps: a running one has no
            // finishedAt yet, and a missing pair must not show a bogus 0 s.
            const startedAt = Number(step.startedAt);
            const finishedAt = Number(step.finishedAt);
            if (Number.isFinite(startedAt) && Number.isFinite(finishedAt) && finishedAt >= startedAt) {
                const duration = document.createElement("span");
                duration.className = "agent-step-duration";
                duration.textContent = formatDuration(finishedAt - startedAt);
                meta.appendChild(duration);
            }
            meta.appendChild(statusLabel);
            header.append(title, meta);
            row.appendChild(header);
            // The raw tool name is not part of the header: it sits in its own
            // collapsed "Command" block, so the step still maps to logs while the
            // title stays a short localized action.
            const toolName = typeof step.name === "string" ? step.name.trim() : "";
            if (toolName) {
                // read_file repeats its target in the command block: the header only
                // keeps the file name, so the full workspace path lives here.
                const commandText = readFileTarget
                    ? `${toolName} ${formatReadFileTarget(readFileTarget)}`
                    : toolName;
                row.appendChild(
                    createStepPayload(
                        "agentStepCommand",
                        "Command",
                        commandText,
                        "agentStepCopyCommand",
                        "Copy command",
                    ),
                );
            }
            const args = typeof step.args === "string" ? step.args.trim() : "";
            if (args) {
                row.appendChild(
                    createStepPayload("agentStepArgs", "Arguments", args, "agentStepCopyArgs", "Copy arguments"),
                );
            }
            const result = typeof step.result === "string" ? step.result.trim() : "";
            if (result) {
                row.appendChild(
                    createStepPayload("agentStepResult", "Result", result, "agentStepCopyResult", "Copy result"),
                );
            }
            return row;
        }

        // The summary carries the aggregates of the run: the total count is
        // always visible, while failed and still running steps only appear when
        // they exist, so a clean run stays a single short label.
        function createAgentStepsSummary(steps) {
            const container = document.createElement("span");
            container.className = "agent-steps-summary";
            const total = document.createElement("span");
            total.className = "agent-steps-count";
            total.textContent = `${t("agentSteps", "Agent steps")}: ${steps.length}`;
            container.appendChild(total);
            let failed = 0;
            let running = 0;
            for (const step of steps) {
                if (step?.status === "error") failed += 1;
                else if (step?.status !== "ok") running += 1;
            }
            if (failed > 0) {
                const failedLabel = document.createElement("span");
                failedLabel.className = "agent-steps-failed";
                failedLabel.textContent = `${t("agentStepsFailed", "Failed")}: ${failed}`;
                container.appendChild(failedLabel);
            }
            if (running > 0) {
                const runningLabel = document.createElement("span");
                runningLabel.className = "agent-steps-running";
                runningLabel.textContent = `${t("agentStepsRunning", "Running")}: ${running}`;
                container.appendChild(runningLabel);
            }
            return container;
        }

        // Renders the collapsible agent step list stored in message metadata.
        function renderAgentSteps(metadata) {
            const steps = Array.isArray(metadata?.agentSteps) ? metadata.agentSteps : [];
            if (steps.length === 0) return null;
            const details = document.createElement("details");
            details.className = "agent-steps";
            const summary = document.createElement("summary");
            summary.appendChild(createAgentStepsSummary(steps));
            details.appendChild(summary);
            const list = document.createElement("div");
            list.className = "agent-steps-list";
            // The oldest steps are folded behind a button, so a long run does not
            // push the answer out of view.
            const hiddenCount = Math.max(0, steps.length - AGENT_STEPS_VISIBLE_MAX);
            for (const step of steps.slice(hiddenCount)) {
                const row = createStepRow(step);
                if (row) list.appendChild(row);
            }
            if (hiddenCount > 0) {
                const more = document.createElement("button");
                more.type = "button";
                more.className = "agent-steps-more";
                more.textContent = `${t("agentStepsShowMore", "Show earlier steps")} (${hiddenCount})`;
                more.addEventListener("click", () => {
                    const fragment = document.createDocumentFragment();
                    for (const step of steps.slice(0, hiddenCount)) {
                        const row = createStepRow(step);
                        if (row) fragment.appendChild(row);
                    }
                    list.insertBefore(fragment, list.firstChild);
                    more.remove();
                });
                list.appendChild(more);
            }
            details.appendChild(list);
            return details;
        }

        function createStepPayload(titleKey, fallback, text, copyLabelKey, copyFallbackLabel) {
            const payload = document.createElement("details");
            payload.className = "agent-step-payload";
            const summary = document.createElement("summary");
            summary.className = "agent-step-payload-summary";
            const label = document.createElement("span");
            label.className = "agent-step-payload-title";
            label.textContent = t(titleKey, fallback);
            const copy = createCopyButton(text, copyLabelKey, copyFallbackLabel);
            // The copy action must not toggle the collapsible payload block.
            copy.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
            summary.append(label, copy);
            const pre = document.createElement("pre");
            pre.textContent = text;
            payload.append(summary, pre);
            return payload;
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
                // A cancelled user message keeps the steps of the interrupted run.
                const cancelledSteps = renderAgentSteps(metadata);
                if (cancelledSteps) bubble.appendChild(cancelledSteps);
                messages.appendChild(block);
                scrollToBottomIfNear();
                return;
            }
            // The stored step list is placed before the answer text: the tool
            // trail is read first and the prose it produced follows below, which
            // matches the slot order of the streaming bubble.
            const agentSteps = renderAgentSteps(metadata);
            if (agentSteps) bubble.appendChild(agentSteps);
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

        // Slots of the transient run UI inside the streaming assistant bubble: the
        // status line and the live step list belong to the bubble instead of
        // floating in the transcript.
        const STREAMING_SLOT_NAMES = ["agent-status-slot", "agent-steps-slot"];

        // Canonical top-to-bottom order inside the streaming bubble: run status,
        // thinking block, live steps, answer text.
        const STREAMING_SLOT_ORDER = ["agent-status-slot", "thinking-container", "agent-steps-slot", "stream-text"];

        function streamingSlotOrder(element) {
            for (const name of String(element.className || "").split(/\s+/)) {
                const index = STREAMING_SLOT_ORDER.indexOf(name);
                if (index !== -1) return index;
            }
            return -1;
        }

        // A slot created lazily must land exactly at its canonical place: appending
        // it (or inserting it before the answer text only) would put the run status
        // below the thinking block and the live steps.
        function insertStreamingSlot(bubble, slot) {
            const slotOrder = streamingSlotOrder(slot);
            if (slotOrder === -1) {
                bubble.appendChild(slot);
                return;
            }
            const nextSibling = Array.from(bubble.children).find((child) => {
                const childOrder = streamingSlotOrder(child);
                return childOrder > slotOrder;
            });
            if (nextSibling) {
                bubble.insertBefore(slot, nextSibling);
            } else {
                bubble.appendChild(slot);
            }
        }

        // The transcript can be re-rendered (hydration, session switch) or the row
        // removed (failed request) while the reference to the streaming row is
        // still alive. A detached row must be forgotten, otherwise chunks and the
        // transient run UI are written into a node that is no longer displayed.
        function dropDetachedStreamingAssistant() {
            if (streamingAssistantRow && !streamingAssistantRow.isConnected) {
                streamingAssistantRow = null;
            }
        }

        // The bubble is created on demand: both the chunk path and the transient run
        // UI need its slots, and a run can report a tool call before the first chunk.
        function createStreamingAssistantRow() {
            streamingAssistantRow = document.createElement("div");
            streamingAssistantRow.className = "message-row assistant";
            const bubble = document.createElement("div");
            bubble.className = "message assistant";
            bubble.innerHTML =
                `<div class="agent-status-slot"></div>` +
                `<div class="thinking-container"></div>` +
                `<div class="agent-steps-slot"></div>` +
                `<div class="stream-text"></div>`;
            streamingAssistantRow.appendChild(bubble);
            messages.appendChild(streamingAssistantRow);
            // The slots exist only now, so the already created transient run UI
            // (if any) is re-anchored into the fresh bubble.
            if (typeof onStreamingAssistantCreated === "function") onStreamingAssistantCreated();
            scrollChatToBottom();
        }

        // Lookup only: never creates a bubble. Used by callbacks that run while the
        // bubble is being created — creating the row there would recurse.
        function getExistingStreamingSlot(name) {
            if (!STREAMING_SLOT_NAMES.includes(name)) return null;
            if (!streamingAssistantRow) return null;
            const bubble = streamingAssistantRow.querySelector(".message.assistant");
            if (!bubble) return null;
            return bubble.querySelector(`.${name}`);
        }

        function getStreamingSlot(name) {
            if (!STREAMING_SLOT_NAMES.includes(name)) return null;
            dropDetachedStreamingAssistant();
            if (!streamingAssistantRow) createStreamingAssistantRow();
            if (!streamingAssistantRow) return null;
            const bubble = streamingAssistantRow.querySelector(".message.assistant");
            if (!bubble) return null;
            let slot = bubble.querySelector(`.${name}`);
            if (!slot) {
                slot = document.createElement("div");
                slot.className = name;
                // Keep the canonical order even when a slot is created lazily:
                // status and live steps stay above the answer text.
                insertStreamingSlot(bubble, slot);
            }
            return slot;
        }

        function updateStreamingAssistantChunk(message) {
            dropDetachedStreamingAssistant();
            if (!streamingAssistantRow) createStreamingAssistantRow();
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
            } else if (message.name === "run_command") {
                // A command has no path: show the command itself, in full. Anything
                // shorter than what will actually run is an uninformed approval.
                let commandText = typeof message.command === "string" ? message.command : "";
                if (!commandText) {
                    try {
                        const args = JSON.parse(String(message.arguments || "{}"));
                        if (typeof args.command === "string") commandText = args.command;
                    } catch {
                        commandText = "";
                    }
                }
                commandText = commandText.trim();
                const commandLabel = document.createElement("div");
                commandLabel.className = "tool-permission-command-label";
                commandLabel.textContent = t("permissionCommandLabel", "Command");
                detail.textContent = "";
                detail.append(commandLabel);
                if (commandText) {
                    const pre = document.createElement("pre");
                    pre.className = "tool-permission-command";
                    pre.textContent = commandText;
                    detail.appendChild(pre);
                }
            } else {
                detail.textContent = String(message.path || "");
            }
            if (message.name === "run_command" && message.notice === "unrestricted_shell") {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = t("permissionCommandWarning", "The command runs at the workspace root and is NOT limited by the file access rules: it can read any file the user can read (for example .env) and reach the network. Child environment variables are filtered by an allowlist.");
                detail.appendChild(notice);
            }
            // The main process decides whether "allow all" is honoured: it says no
            // for compound scripts and for anything the guard flagged, so the card
            // must not offer a button whose answer would be silently downgraded.
            const oneTimeOnly = message.name === "run_command" && !message.sessionApprovable;
            // Mutually exclusive branches: the "asks again" and "may be remembered"
            // texts can never show up together, even if the condition is edited later.
            if (oneTimeOnly) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = t("permissionCommandOneTime", "This decision applies to this command only: every new command asks again.");
                detail.appendChild(notice);
            } else if (message.name === "run_command" && message.sessionApprovable) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = t("permissionCommandSessionNotice", "If you allow it for this chat, exactly this command text will not ask again until the workspace files change.");
                detail.appendChild(notice);
            }
            if (message.name === "run_command" && message.unlistedBinary) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = t("permissionUnlistedBinaryWarning", "This command runs a binary that is not part of the usual build tool chain and was not verified by the pattern guard. The guard is heuristic only: check the command yourself before allowing it.");
                detail.appendChild(notice);
            }
            // Destructive but legitimate commands are warned about, not blocked.
            if (message.name === "run_command" && message.destructiveCommand) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = `${t("permissionDestructiveCommandWarning", "This command can delete or overwrite data. It is a warning, not a block: check that exactly the intended files are affected before allowing it.")} (${t("permissionDestructiveCommandReason", "Reason")}: ${String(message.destructiveCommand)})`;
                detail.appendChild(notice);
            }
            // A redirect reaches the filesystem past the file path policies.
            if (message.name === "run_command" && message.redirectTarget) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = `${t("permissionRedirectWarning", "The command redirects output to a file. The file access rules cover only the file tools, so the write uses your permissions and can change any file.")} (${t("permissionRedirectTargetLabel", "File")}: ${String(message.redirectTarget)})`;
                detail.appendChild(notice);
            }
            // An inline VAR=value prefix changes what runs and bypasses the env filter.
            if (message.name === "run_command" && message.envOverride) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = `${t("permissionEnvOverrideWarning", "This command sets an environment variable that changes what actually runs. The environment filter cannot see inline assignments: the shell sets them itself.")} (${String(message.envOverride)})`;
                detail.appendChild(notice);
            }
            if (message.name === "run_command" && message.gitOption) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = `${t("permissionGitOptionWarning", "The command passes git options that point it at another repository or override its configuration.")} (${t("permissionGitOptionLabel", "Option")}: ${String(message.gitOption)})`;
                detail.appendChild(notice);
            }
            // Shell syntax no pattern list can follow. The approval is the only gate,
            // so the card says the guard gave up instead of implying it checked.
            if (message.name === "run_command" && message.complexShell) {
                const notice = document.createElement("div");
                notice.className = "tool-permission-notice";
                notice.textContent = t("permissionComplexShellWarning", "The command uses shell constructs (substitutions, subshells, wrappers) that the pattern guard cannot follow. Judge the whole command yourself.");
                detail.appendChild(notice);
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
            if (message.name !== "request_budget_increase" && !oneTimeOnly) {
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
            renderAgentSteps,
            getStreamingSlot,
            getExistingStreamingSlot,
            updateStreamingAssistant: updateStreamingAssistantChunk,
            clearStreamingAssistant,
            renderToolPermissionCard: appendToolPermissionCard,
            clearToolPermissionCards,
            clearAllToolPermissionCards,
        };
    }

    window.BegetChat = Object.assign(core || {}, { initRenderer });
})();
