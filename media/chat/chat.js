(function () {
    /** @typedef {{ code: string, name?: string, inputPrice?: number, outputPrice?: number }} ChatModel */
    /** @typedef {{ id: string, title?: string }} ChatSession */
    /** @typedef {{type: string, [key: string]: unknown}} ChatWebviewMessage */

    const core = window.BegetChat;
    const body = document.body;
    const {
        vscode,
        MESSAGE_TYPES,
        state,
        saveReasoningEffortState,
        t,
        formatLimitValue,
        setAriaLabel,
        formatRoubles,
        resolveLocale,
        postMessage,
        normalizeFontSize,
        normalizeFontFamily,
    } = core;
    const {
        SCROLL_NEAR_BOTTOM_PX,
        SEARCH_DEBOUNCE_MS,
        COPY_FEEDBACK_MS,
        MAX_VISIBLE_LINES,
        ALLOWED_REASONING_EFFORTS,
    } = core.constants;

    const modelSelect = document.getElementById("modelSelect");
    const reasoningEffortSelect = document.getElementById("reasoningEffortSelect");
    const questionEl = document.getElementById("question");
    const slashMenu = document.getElementById("slashMenu");
    const manageModelsBtn = document.getElementById("manageModels");
    const modeButton = document.getElementById("modeButton");
    const modeButtonLabel = document.getElementById("modeButtonLabel");
    const modeMenu = document.getElementById("modeMenu");
    const maxResponseLengthBtn = document.getElementById("maxResponseLength");
    const maxContextLengthBtn = document.getElementById("maxContextLength");
    const tokensLimitLabel = document.getElementById("tokensLimitLabel");
    const iterationsLimitLabel = document.getElementById("iterationsLimitLabel");
    const maxAgentIterationsDefaultBtn = document.getElementById("maxAgentIterationsDefault");
    const maxAgentIterationsSessionBtn = document.getElementById("maxAgentIterationsSession");
    const limitActions = document.getElementById("limitActions");
    const iterationLimit = document.getElementById("iterationLimit");
    const modelPricing = document.getElementById("modelPricing");
    const sendBtn = document.getElementById("send");
    const sessionsToggle = document.getElementById("sessionsToggle");
    const sessionsPanel = document.getElementById("sessionsPanel");
    const sessionsList = document.getElementById("sessionsList");
    const sessionsCount = document.getElementById("sessionsCount");
    const refreshSessions = document.getElementById("refreshSessions");
    const sessionFilter = document.getElementById("sessionFilter");
    const sessionPanelSearch = document.getElementById("sessionPanelSearch");
    const exportSessionPanel = document.getElementById("exportSessionPanel");
    const renameSessionPanel = document.getElementById("renameSessionPanel");
    const deleteSessionPanel = document.getElementById("deleteSessionPanel");
    const sessionSelect = document.getElementById("sessionSelect");
    const newSessionBtn = document.getElementById("newSession");
    const deleteSessionBtn = document.getElementById("deleteSession");
    const renameSessionBtn = document.getElementById("renameSession");
    const sessionSearch = document.getElementById("sessionSearch");
    const exportSessionBtn = document.getElementById("exportSession");
    const messages = document.getElementById("messages");
    const loading = document.getElementById("loading");
    let agentStatusElement = null;
    const pendingEditsPanel = document.getElementById("pendingEditsPanel");
    const pendingEditsToggle = document.getElementById("pendingEditsToggle");
    const pendingEditsChevron = document.getElementById("pendingEditsChevron");
    const pendingEditsTitle = document.getElementById("pendingEditsTitle");
    const pendingEditsList = document.getElementById("pendingEditsList");
    const applyAllEditsBtn = document.getElementById("applyAllEdits");
    const discardAllEditsBtn = document.getElementById("discardAllEdits");
    const activeBadge = document.getElementById("activeBadge");
    const contextBadgeLabel = document.getElementById("contextBadgeLabel");
    const contextBadgeIcon = document.getElementById("contextBadgeIcon");
    const addContextBtn = document.getElementById("addContextBtn");
    const attachmentMenu = document.getElementById("attachmentMenu");
    const extraBadges = document.getElementById("extraBadges");
    let lastActiveBadgeSelected = true;
    let lastActiveBadgeTooltip = "";
    let lastPendingEditsStats = {
        filesCount: 0,
        addedLines: 0,
        removedLines: 0,
    };

    const requiredElements = new Map([
        ["modelSelect", modelSelect],
        ["reasoningEffortSelect", reasoningEffortSelect],
        ["question", questionEl],
        ["slashMenu", slashMenu],
        ["manageModels", manageModelsBtn],
        ["modeButton", modeButton],
        ["modeButtonLabel", modeButtonLabel],
        ["modeMenu", modeMenu],
        ["tokensLimitLabel", tokensLimitLabel],
        ["iterationsLimitLabel", iterationsLimitLabel],
        ["maxResponseLength", maxResponseLengthBtn],
        ["maxContextLength", maxContextLengthBtn],
        ["maxAgentIterationsDefault", maxAgentIterationsDefaultBtn],
        ["maxAgentIterationsSession", maxAgentIterationsSessionBtn],
        ["limitActions", limitActions],
        ["iterationLimit", iterationLimit],
        ["modelPricing", modelPricing],
        ["send", sendBtn],
        ["sessionsToggle", sessionsToggle],
        ["sessionsPanel", sessionsPanel],
        ["sessionsList", sessionsList],
        ["sessionsCount", sessionsCount],
        ["refreshSessions", refreshSessions],
        ["sessionFilter", sessionFilter],
        ["sessionPanelSearch", sessionPanelSearch],
        ["exportSessionPanel", exportSessionPanel],
        ["renameSessionPanel", renameSessionPanel],
        ["deleteSessionPanel", deleteSessionPanel],
        ["sessionSelect", sessionSelect],
        ["newSession", newSessionBtn],
        ["deleteSession", deleteSessionBtn],
        ["renameSession", renameSessionBtn],
        ["sessionSearch", sessionSearch],
        ["exportSession", exportSessionBtn],
        ["messages", messages],
        ["loading", loading],
        ["activeBadge", activeBadge],
        ["contextBadgeLabel", contextBadgeLabel],
        ["contextBadgeIcon", contextBadgeIcon],
        ["addContextBtn", addContextBtn],
        ["attachmentMenu", attachmentMenu],
        ["extraBadges", extraBadges],
        ["pendingEditsPanel", pendingEditsPanel],
        ["pendingEditsToggle", pendingEditsToggle],
        ["pendingEditsTitle", pendingEditsTitle],
        ["pendingEditsList", pendingEditsList],
        ["applyAllEdits", applyAllEditsBtn],
        ["discardAllEdits", discardAllEditsBtn],
    ]);
    const missingIds = [...requiredElements].filter(([, element]) => !element).map(([id]) => id);
    if (missingIds.length > 0) {
        console.error("Beget AI chat: missing required DOM elements:", missingIds);
        return;
    }

    function updateLimitLabels() {
        const responseLabel = t("maximumResponseLength", "Answer");
        const contextLabel = t("maximumContextLength", "Context");
        const defaultLabel = t("defaultMaxAgentIterations", "Std");
        const sessionLabel = t("sessionMaxAgentIterations", "Sess");
        tokensLimitLabel.textContent = t("tokensLimit", "Tokens");
        iterationsLimitLabel.textContent = t("iterationsLimit", "Iterations");
        maxResponseLengthBtn.textContent = `${responseLabel}: ${formatLimitValue(state.maxTokens)}`;
        maxContextLengthBtn.textContent = `${contextLabel}: ${formatLimitValue(state.maxContextTokens)}`;
        maxAgentIterationsDefaultBtn.textContent = `${defaultLabel}: ${state.maxAgentIterations}`;
        maxAgentIterationsSessionBtn.textContent =
            state.sessionMaxAgentIterationsOverride === null
                ? `${sessionLabel}: —`
                : `${sessionLabel}: ${state.sessionMaxAgentIterationsOverride}`;
        const tokensTitle = t("tokensLimitTitle", "tokens");
        maxResponseLengthBtn.title = `${responseLabel}: ${state.maxTokens} ${tokensTitle}`;
        maxContextLengthBtn.title = `${contextLabel}: ${state.maxContextTokens} ${tokensTitle}`;
        maxAgentIterationsDefaultBtn.title = `${defaultLabel}: ${state.maxAgentIterations}`;
        maxAgentIterationsSessionBtn.title =
            state.sessionMaxAgentIterationsOverride === null
                ? `${sessionLabel}: ${t("inheritedFrom", "inherited from")} ${defaultLabel} (${state.maxAgentIterations})`
                : `${sessionLabel}: ${state.sessionMaxAgentIterationsOverride}`;
    }

    function updateActiveBadgeState(
        label,
        selected = lastActiveBadgeSelected,
        tooltip = lastActiveBadgeTooltip,
    ) {
        lastActiveBadgeSelected = selected === false ? false : true;
        lastActiveBadgeTooltip = tooltip;
        activeBadge.hidden = !label;
        if (!label) {
            activeBadge.removeAttribute("role");
            activeBadge.removeAttribute("aria-label");
            activeBadge.title = "";
            contextBadgeLabel.title = "";
            return;
        }
        const blockedText = t("activeContextDisabled", "Active file is blocked from chat context");
        const isBlocked = selected === false;
        const badgeTitle = tooltip || label;
        contextBadgeLabel.title = isBlocked ? `${badgeTitle}\n${blockedText}` : badgeTitle;
        activeBadge.title = isBlocked ? blockedText : badgeTitle;
        activeBadge.setAttribute("role", "img");
        activeBadge.setAttribute("aria-label", isBlocked ? `${badgeTitle}. ${blockedText}` : badgeTitle);
    }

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

    function buildSlashCommands() {
        return [
            { cmd: "/remember", desc: t("rememberDesc", "/remember"), instant: false },
            { cmd: "/rules", desc: t("rulesDesc", "/rules"), instant: false },
            { cmd: "/explain", desc: t("explainDesc", "/explain"), instant: false },
            { cmd: "/fix", desc: t("fixDesc", "/fix"), instant: false },
            { cmd: "/tests", desc: t("testsDesc", "/tests"), instant: false },
            { cmd: "/review", desc: t("reviewDesc", "/review"), instant: false },
            { cmd: "/clear", desc: t("clearDesc", "/clear"), instant: false },
        ];
    }
    let SLASH_COMMANDS = buildSlashCommands();

    let resizeQuestionFrame = null;
    let textareaMetrics = null;
    const resizeQuestion = () => {
        if (resizeQuestionFrame !== null) {
            cancelAnimationFrame(resizeQuestionFrame);
        }
        resizeQuestionFrame = requestAnimationFrame(() => {
            resizeQuestionFrame = null;
            if (!textareaMetrics) {
                const style = getComputedStyle(questionEl);
                textareaMetrics = {
                    lineHeight: Number.parseFloat(style.lineHeight) || Number.parseFloat(state.fontSize) * 1.15,
                    paddingTop: Number.parseFloat(style.paddingTop) || 0,
                    paddingBottom: Number.parseFloat(style.paddingBottom) || 0,
                };
            }
            const lineHeight = textareaMetrics.lineHeight;
            const paddingTop = textareaMetrics.paddingTop;
            const paddingBottom = textareaMetrics.paddingBottom;
            const verticalPadding = paddingTop + paddingBottom;
            const minHeight = lineHeight + verticalPadding;
            const maxHeight = lineHeight * MAX_VISIBLE_LINES + verticalPadding;

            questionEl.style.height = "auto";
            const contentHeight = questionEl.scrollHeight;
            const nextHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
            questionEl.style.height = `${nextHeight}px`;
            questionEl.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
        });
    };
    let textareaObservedWidth = 0;
    let textareaResizeObserver = null;
    if ("ResizeObserver" in window) {
        textareaResizeObserver = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width || 0;
            if (width && width !== textareaObservedWidth) {
                textareaObservedWidth = width;
                textareaMetrics = null;
                resizeQuestion();
            }
        });
        textareaResizeObserver.observe(questionEl);
    }
    function applyTranslations() {
        const messageLabel = t("message", "Message");
        questionEl.placeholder = t("messagePlaceholder", "Ask me anything");
        setAriaLabel(questionEl, "message", messageLabel);
        setAriaLabel(slashMenu, "slashCommands", "Slash commands");
        document.querySelectorAll("[data-i18n-key]").forEach((item) => {
            const key = item.dataset.i18nKey;
            if (item.dataset.fallbackText === undefined) {
                item.dataset.fallbackText = item.textContent;
            }
            if (item.matches("span, strong, .attachment-menu-title")) {
                item.textContent = t(key, item.dataset.fallbackText);
            }
        });
        setAriaLabel(sessionsToggle, "sessions", "Sessions");
        setAriaLabel(manageModelsBtn, "manageModels", "Manage models");
        setActiveMode(state.activeMode);
        setAriaLabel(modeButton, "modeAsk", "Ask");
        modeMenu.querySelectorAll("[data-i18n-key]").forEach((item) => {
            const key = item.dataset.i18nKey;
            if (item.dataset.fallbackText === undefined) {
                item.dataset.fallbackText = item.textContent;
            }
            const label = item.querySelector("span:last-child");
            if (label) {
                label.textContent = t(key, item.dataset.fallbackText);
            }
        });
        setAriaLabel(maxResponseLengthBtn, "maximumResponseLength", "Maximum response length");
        setAriaLabel(maxContextLengthBtn, "maximumContextLength", "Maximum context length");
        setAriaLabel(
            maxAgentIterationsDefaultBtn,
            "defaultMaxAgentIterations",
            "Default maximum Agent iterations",
        );
        setAriaLabel(
            maxAgentIterationsSessionBtn,
            "sessionMaxAgentIterations",
            "Session maximum Agent iterations",
        );
        setAriaLabel(modelSelect, "model", "Beget AI model");
        setAriaLabel(reasoningEffortSelect, "reasoningEffort", "Reasoning effort");
        reasoningEffortSelect.querySelectorAll("[data-i18n-key]").forEach((option) => {
            const key = option.dataset.i18nKey;
            if (option.dataset.fallbackText === undefined) {
                option.dataset.fallbackText = option.textContent;
            }
            option.textContent = t(key, option.dataset.fallbackText);
        });
        updateLimitLabels();
        setAriaLabel(sendBtn, "send", "Send");
        setAriaLabel(sessionSelect, "sessionTitle", "Chat sessions");
        sessionSearch.placeholder = t("search", "Search");
        setAriaLabel(sessionSearch, "search", "Search");
        setAriaLabel(exportSessionBtn, "exportChat", "Export");
        setAriaLabel(newSessionBtn, "newChat", "New chat");
        setAriaLabel(deleteSessionBtn, "deleteSession", "Delete current chat");
        setAriaLabel(renameSessionBtn, "renameChat", "Rename chat");
        setAriaLabel(addContextBtn, "addContext", "Add context");
        setAriaLabel(sessionsPanel, "sessions", "Sessions");
        setAriaLabel(refreshSessions, "refreshSessions", "Refresh");
        setAriaLabel(sessionFilter, "filterSessions", "Filter");
        setAriaLabel(exportSessionPanel, "exportChat", "Export");
        setAriaLabel(renameSessionPanel, "renameChat", "Rename");
        setAriaLabel(deleteSessionPanel, "deleteSession", "Delete");
        sessionPanelSearch.placeholder = t("search", "Search");
        setAriaLabel(limitActions, "contextAndResponseLimits", "Context and response limits");
        setAriaLabel(iterationLimit, "maximumAgentIterations", "Maximum Agent iterations");
        const editedFilesLabel = t("editedFilesSummary", "Changed files");
        pendingEditsTitle.textContent =
            `${editedFilesLabel}: ${lastPendingEditsStats.filesCount} ` +
            `(+${lastPendingEditsStats.addedLines} -${lastPendingEditsStats.removedLines})`;
        const applyAllLabel = t("applyAllEdits", "Save all");
        const discardAllLabel = t("discardAllEdits", "Revert all");
        applyAllEditsBtn.textContent = applyAllLabel;
        applyAllEditsBtn.setAttribute("aria-label", applyAllLabel);
        discardAllEditsBtn.textContent = discardAllLabel;
        discardAllEditsBtn.setAttribute("aria-label", discardAllLabel);
        updateActiveBadgeState(
            contextBadgeLabel.textContent,
            lastActiveBadgeSelected,
            lastActiveBadgeTooltip,
        );
        const updatedSlashCommands = buildSlashCommands();
        SLASH_COMMANDS = updatedSlashCommands;
        if (!slashMenu.hidden) {
            renderSlashMenu();
        }
    }
    applyTranslations();
    let pendingModelCode = null;
    let pendingReasoningEffort = null;
    let pendingModelTimer = null;
    let pendingReasoningTimer = null;
    function updateModelPricing() {
        const model = state.models.find((item) => item.code === state.activeModel);
        if (!model) {
            modelPricing.textContent = "";
            modelPricing.removeAttribute("title");
            return;
        }
        const hasInputPrice = typeof model.inputPrice === "number" && Number.isFinite(model.inputPrice);
        const hasOutputPrice =
            typeof model.outputPrice === "number" && Number.isFinite(model.outputPrice);
        const inputLabel = hasInputPrice ? `${formatRoubles(model.inputPrice)} ₽` : "—";
        const outputLabel = hasOutputPrice ? `${formatRoubles(model.outputPrice)} ₽` : "—";
        const label = `in ${inputLabel} | out ${outputLabel}`;
        modelPricing.textContent = label;
        modelPricing.title = label;
    }
    /** @param {ChatModel[]} list */
    function renderModels(list, currentCode) {
        const validModels = Array.isArray(list)
            ? list.filter((model) => model && typeof model === "object" && typeof model.code === "string")
            : [];
        modelSelect.replaceChildren();
        const fragment = document.createDocumentFragment();
        if (validModels.length === 0) {
            const placeholder = document.createElement("option");
            placeholder.value = "";
            placeholder.disabled = true;
            placeholder.selected = true;
            placeholder.textContent = t("noModels", "No models available");
            fragment.appendChild(placeholder);
        }
        for (const model of validModels) {
            const option = document.createElement("option");
            option.value = model.code;
            option.textContent = model.name || model.code || "—";
            fragment.appendChild(option);
        }
        modelSelect.appendChild(fragment);
        const preferredCode = pendingModelCode?.code || currentCode;
        const targetCode = validModels.some((model) => model.code === preferredCode)
            ? preferredCode
            : validModels[0]?.code || "";
        modelSelect.value = targetCode;
        state.activeModel = targetCode;
        updateModelPricing();
    }
    renderModels(state.models, state.activeModel);
    modelSelect.addEventListener("change", () => {
        if (modelSelect.value && modelSelect.value !== state.activeModel) {
            const previousModel = state.activeModel;
            state.activeModel = modelSelect.value;
            updateModelPricing();
            pendingModelCode = { code: state.activeModel, previousCode: previousModel };
            if (pendingModelTimer) clearTimeout(pendingModelTimer);
            pendingModelTimer = setTimeout(() => {
                if (pendingModelCode) {
                    state.activeModel = pendingModelCode.previousCode;
                    pendingModelCode = null;
                    renderModels(state.models, state.activeModel);
                }
                pendingModelTimer = null;
            }, 3000);
            postMessage({ type: MESSAGE_TYPES.switchModel, code: state.activeModel });
        }
    });
    reasoningEffortSelect.value = ALLOWED_REASONING_EFFORTS.includes(state.activeReasoningEffort)
        ? state.activeReasoningEffort
        : "auto";
    reasoningEffortSelect.addEventListener("change", () => {
        const previousEffort = state.activeReasoningEffort;
        state.activeReasoningEffort = ALLOWED_REASONING_EFFORTS.includes(reasoningEffortSelect.value)
            ? reasoningEffortSelect.value
            : "auto";
        pendingReasoningEffort = { effort: state.activeReasoningEffort, previousEffort };
        if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
        saveReasoningEffortState(state.activeReasoningEffort);
        pendingReasoningTimer = setTimeout(() => {
            if (pendingReasoningEffort) {
                state.activeReasoningEffort = pendingReasoningEffort.previousEffort;
                reasoningEffortSelect.value = state.activeReasoningEffort;
                saveReasoningEffortState(state.activeReasoningEffort);
            }
            pendingReasoningEffort = null;
            pendingReasoningTimer = null;
        }, 3000);
        postMessage({ type: MESSAGE_TYPES.switchReasoningEffort, effort: state.activeReasoningEffort });
    });
    let activeSessionId = "";
    let titleFilterOnly = false;
    let renderedSessions = [];
    function updateSessionButtons() {
        const hasActiveSession = Boolean(activeSessionId);
        deleteSessionBtn.disabled = !hasActiveSession;
        renameSessionBtn.disabled = !hasActiveSession;
        deleteSessionPanel.disabled = !hasActiveSession;
        renameSessionPanel.disabled = !hasActiveSession;
    }
    function formatSessionTime(timestamp) {
        const value = Number(timestamp);
        if (!Number.isFinite(value) || value <= 0) {
            return "";
        }
        const elapsed = Math.max(0, Date.now() - value);
        const minute = 60 * 1000;
        const hour = 60 * minute;
        const day = 24 * hour;
        if (elapsed < hour) {
            const minutes = Math.max(1, Math.floor(elapsed / minute));
            return state.locale === "ru" ? `${minutes} мин назад` : `${minutes}m ago`;
        }
        if (elapsed < day) {
            const hours = Math.floor(elapsed / hour);
            return state.locale === "ru" ? `${hours} ч назад` : `${hours}h ago`;
        }
        if (elapsed < 7 * day) {
            const days = Math.floor(elapsed / day);
            return state.locale === "ru" ? `${days} дн назад` : `${days}d ago`;
        }
        return new Date(value).toLocaleDateString(state.locale === "ru" ? "ru-RU" : undefined, {
            month: "short",
            day: "numeric",
        });
    }
    function renderSessions(sessions, currentId) {
        const sessionList = Array.isArray(sessions)
            ? sessions.filter(
                (session) => session && typeof session === "object" && typeof session.id === "string",
            )
            : [];
        renderedSessions = sessionList;
        activeSessionId = sessionList.some((session) => session.id === currentId)
            ? currentId
            : sessionList[0]?.id || "";
        sessionSelect.replaceChildren();
        const fragment = document.createDocumentFragment();
        if (sessionList.length === 0) {
            const placeholder = document.createElement("option");
            placeholder.value = "";
            placeholder.disabled = true;
            placeholder.selected = true;
            placeholder.textContent = t("noSessions", "No chat sessions");
            fragment.appendChild(placeholder);
        }
        for (const session of sessionList) {
            const option = document.createElement("option");
            option.value = session.id;
            option.textContent = session.title || t("newChat", "New chat");
            fragment.appendChild(option);
        }
        sessionSelect.appendChild(fragment);
        sessionSelect.value = activeSessionId;
        const titleQuery = titleFilterOnly ? sessionPanelSearch.value.trim().toLowerCase() : "";
        const displayedSessions = titleQuery
            ? sessionList.filter((session) => (session.title || "").toLowerCase().includes(titleQuery))
            : sessionList;
        sessionsCount.textContent = String(displayedSessions.length);
        sessionsList.replaceChildren();
        if (displayedSessions.length === 0) {
            const empty = document.createElement("div");
            empty.className = "sessions-empty";
            empty.textContent = t("noSessions", "No chat sessions");
            sessionsList.appendChild(empty);
        }
        for (const session of displayedSessions) {
            const row = document.createElement("div");
            row.className = "session-row";
            row.setAttribute("role", "listitem");
            row.dataset.sessionId = session.id;
            row.tabIndex = 0;
            if (session.id === activeSessionId) {
                row.classList.add("active");
                row.setAttribute("aria-current", "true");
            }
            const content = document.createElement("div");
            content.className = "session-row-content";
            const title = document.createElement("span");
            title.className = "session-row-title";
            title.textContent = session.title || t("newChat", "New chat");
            const time = document.createElement("span");
            time.className = "session-row-time";
            time.textContent = formatSessionTime(session.updatedAt);
            content.append(title, time);
            if (session.pinned) {
                title.prepend(document.createTextNode("📌 "));
            }
            const actions = document.createElement("div");
            actions.className = "session-row-actions";
            const addAction = (label, symbol, action) => {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "session-row-action";
                button.title = label;
                button.setAttribute("aria-label", label);
                button.textContent = symbol;
                button.addEventListener("click", (event) => {
                    event.stopPropagation();
                    action();
                });
                actions.appendChild(button);
            };
            addAction(session.pinned ? t("unpinSession", "Unpin") : t("pinSession", "Pin"), "📌", () => {
                postMessage({ type: MESSAGE_TYPES.pinSession, id: session.id });
            });
            addAction(t("renameChat", "Rename"), "✎", () => {
                postMessage({ type: MESSAGE_TYPES.renameSession, id: session.id });
            });
            addAction(t("archiveSession", "Archive"), "▣", () => {
                postMessage({ type: MESSAGE_TYPES.archiveSession, id: session.id });
            });
            addAction(t("deleteSessionRow", "Delete chat"), "⌫", () => {
                postMessage({ type: MESSAGE_TYPES.deleteSession, id: session.id });
            });
            row.append(content, actions);
            const openSession = () => {
                activeSessionId = session.id;
                updateSessionButtons();
                setSessionsOpen(false);
                postMessage({ type: MESSAGE_TYPES.switchSession, id: session.id });
            };
            row.addEventListener("click", openSession);
            row.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openSession();
                }
            });
            sessionsList.appendChild(row);
        }
        updateSessionButtons();
    }
    sessionSelect.addEventListener("change", () => {
        const selectedSessionId = sessionSelect.value;
        if (!selectedSessionId) {
            return;
        }
        activeSessionId = selectedSessionId;
        clearSessionSearchTimer();
        sessionSearch.value = "";
        updateSessionButtons();
        postMessage({ type: MESSAGE_TYPES.switchSession, id: selectedSessionId });
    });
    newSessionBtn.addEventListener("click", () => {
        clearSessionSearchTimer();
        sessionSearch.value = "";
        setSessionsOpen(false);
        postMessage({ type: MESSAGE_TYPES.newSession });
    });
    deleteSessionBtn.addEventListener("click", () => {
        if (activeSessionId) {
            postMessage({ type: MESSAGE_TYPES.deleteSession, id: activeSessionId });
        }
    });
    renameSessionBtn.addEventListener("click", () => {
        if (activeSessionId) {
            postMessage({ type: MESSAGE_TYPES.renameSession });
        }
    });
    let sessionSearchTimer = null;
    function clearSessionSearchTimer() {
        if (sessionSearchTimer !== null) {
            clearTimeout(sessionSearchTimer);
            sessionSearchTimer = null;
        }
    }
    sessionSearch.addEventListener("input", () => {
        clearSessionSearchTimer();
        sessionSearchTimer = setTimeout(() => {
            sessionSearchTimer = null;
            postMessage({ type: MESSAGE_TYPES.searchSessions, query: sessionSearch.value.trim() });
        }, SEARCH_DEBOUNCE_MS);
    });
    function setSessionsOpen(open) {
        sessionsPanel.hidden = !open;
        sessionsToggle.setAttribute("aria-expanded", String(open));
        sessionsToggle.classList.toggle("active", open);
        body.classList.toggle("sessions-open", open);
        if (open) {
            sessionPanelSearch.value = "";
            sessionPanelSearch.focus();
        }
    }
    sessionsToggle.addEventListener("click", () => {
        setSessionsOpen(sessionsPanel.hidden);
    });
    sessionPanelSearch.addEventListener("input", () => {
        clearSessionSearchTimer();
        sessionSearch.value = sessionPanelSearch.value;
        sessionSearchTimer = setTimeout(() => {
            sessionSearchTimer = null;
            postMessage({
                type: MESSAGE_TYPES.searchSessions,
                query: sessionPanelSearch.value.trim(),
            });
        }, SEARCH_DEBOUNCE_MS);
    });
    refreshSessions.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.searchSessions, query: sessionPanelSearch.value.trim() });
    });
    sessionFilter.addEventListener("click", () => {
        titleFilterOnly = !titleFilterOnly;
        sessionFilter.classList.toggle("active", titleFilterOnly);
        sessionFilter.setAttribute("aria-pressed", String(titleFilterOnly));
        renderSessions(renderedSessions, activeSessionId);
    });
    exportSessionPanel.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.exportSession });
    });
    renameSessionPanel.addEventListener("click", () => {
        if (activeSessionId) {
            postMessage({ type: MESSAGE_TYPES.renameSession });
        }
    });
    deleteSessionPanel.addEventListener("click", () => {
        if (activeSessionId) {
            postMessage({ type: MESSAGE_TYPES.deleteSession, id: activeSessionId });
        }
    });
    exportSessionBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.exportSession });
    });
    manageModelsBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.manageModels });
    });
    maxResponseLengthBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.setMaxResponseLength });
    });
    maxContextLengthBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.setMaxContextLength });
    });
    maxAgentIterationsDefaultBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.setMaxAgentIterations, scope: "default" });
    });
    maxAgentIterationsSessionBtn.addEventListener("click", () => {
        postMessage({ type: MESSAGE_TYPES.setMaxAgentIterations, scope: "session" });
    });
    const lifecycleController = new AbortController();
    window.addEventListener("blur", () => clearSessionSearchTimer(), {
        signal: lifecycleController.signal,
    });
    window.addEventListener(
        "resize",
        () => {
            textareaMetrics = null;
            resizeQuestion();
        },
        { signal: lifecycleController.signal },
    );
    window.addEventListener(
        "pagehide",
        () => {
            clearSessionSearchTimer();
            if (pendingModelTimer) clearTimeout(pendingModelTimer);
            if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
            pendingModelTimer = null;
            pendingReasoningTimer = null;
            if (textareaResizeObserver) {
                textareaResizeObserver.disconnect();
                textareaResizeObserver = null;
            }
            if (resizeQuestionFrame !== null) {
                cancelAnimationFrame(resizeQuestionFrame);
                resizeQuestionFrame = null;
            }
            if (pendingBottomScrollFrame !== null) {
                cancelAnimationFrame(pendingBottomScrollFrame);
                pendingBottomScrollFrame = null;
            }
            stopLoadingIndicator();
            lifecycleController.abort();
        },
        { signal: lifecycleController.signal },
    );
    document.addEventListener(
        "visibilitychange",
        () => {
            if (document.hidden) {
                clearSessionSearchTimer();
                if (resizeQuestionFrame !== null) {
                    cancelAnimationFrame(resizeQuestionFrame);
                    resizeQuestionFrame = null;
                }
                stopLoadingIndicator();
            }
        },
        { signal: lifecycleController.signal },
    );

    function isNearBottom() {
        return messages.scrollHeight - messages.scrollTop - messages.clientHeight < SCROLL_NEAR_BOTTOM_PX;
    }
    let pendingBottomScrollFrame = null;
    function scrollChatToBottom() {
        if (pendingBottomScrollFrame !== null) {
            cancelAnimationFrame(pendingBottomScrollFrame);
        }
        pendingBottomScrollFrame = requestAnimationFrame(() => {
            pendingBottomScrollFrame = null;
            messages.scrollTop = messages.scrollHeight;
        });
    }
    function scrollToBottomIfNear() {
        if (isNearBottom()) {
            messages.scrollTop = messages.scrollHeight;
        }
    }
    function closeAttachmentMenu() {
        attachmentMenu.hidden = true;
        addContextBtn.setAttribute("aria-expanded", "false");
    }

    function closeModeMenu() {
        modeMenu.hidden = true;
        modeButton.setAttribute("aria-expanded", "false");
    }

    function setActiveMode(mode) {
        state.activeMode = mode === "agent" || mode === "agent-readonly" ? mode : "ask";
        const modeLabels = {
            ask: ["modeAsk", "Ask"],
            agent: ["modeAgent", "Agent"],
            "agent-readonly": ["modeAgentReadOnly", "Agent read-only"],
        };
        const [labelKey, labelFallback] = modeLabels[state.activeMode];
        modeButtonLabel.textContent = t(labelKey, labelFallback);
        modeMenu.querySelectorAll("[data-chat-mode]").forEach((item) => {
            const selected = item.dataset.chatMode === state.activeMode;
            item.classList.toggle("selected", selected);
            if (selected) {
                item.setAttribute("aria-current", "true");
            } else {
                item.removeAttribute("aria-current");
            }
        });
    }

    modeButton.addEventListener("click", () => {
        const willOpen = modeMenu.hidden;
        modeMenu.hidden = !willOpen;
        modeButton.setAttribute("aria-expanded", String(willOpen));
        if (willOpen) {
            modeMenu.querySelector(".mode-menu-item:not(:disabled)")?.focus();
        }
    });

    modeMenu.addEventListener("click", (event) => {
        const item = event.target.closest("[data-chat-mode]");
        if (!item || item.disabled) return;
        const selectedMode = item.dataset.chatMode;
        if (selectedMode === "ask" || selectedMode === "agent" || selectedMode === "agent-readonly") {
            setActiveMode(selectedMode);
            postMessage({ type: MESSAGE_TYPES.setChatMode, mode: selectedMode });
            closeModeMenu();
        }
    });

    addContextBtn.setAttribute("aria-haspopup", "menu");
    addContextBtn.setAttribute("aria-expanded", "false");
    addContextBtn.addEventListener("click", () => {
        const willOpen = attachmentMenu.hidden;
        attachmentMenu.hidden = !willOpen;
        addContextBtn.setAttribute("aria-expanded", String(willOpen));
        if (willOpen) {
            attachmentMenu.querySelector(".attachment-menu-item")?.focus();
        }
    });
    attachmentMenu.addEventListener("click", (event) => {
        const item = event.target.closest("[data-attachment-kind]");
        if (!item) return;
        const kind = item.dataset.attachmentKind;
        if (kind !== "file" && kind !== "folder") return;
        closeAttachmentMenu();
        postMessage({ type: MESSAGE_TYPES.pickAttachment, kind });
    });
    document.addEventListener("pointerdown", (event) => {
        if (!attachmentMenu.hidden && !event.target.closest("#attachmentMenu, #addContextBtn")) {
            closeAttachmentMenu();
        }
        if (!modeMenu.hidden && !event.target.closest("#modeMenu, #modeButton")) {
            closeModeMenu();
        }
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !attachmentMenu.hidden) {
            closeAttachmentMenu();
            addContextBtn.focus();
        }
        if (event.key === "Escape" && !modeMenu.hidden) {
            closeModeMenu();
            modeButton.focus();
        }
    });
    let loadingTimer = null;
    let loadingStartedAt = 0;
    let loadingStatusTimer = null;
    let streamingAssistantRow = null;
    let timeFormatter = null;
    let timeFormatterLocale = "";

    function formatTime(value) {
        const date = value ? new Date(value) : new Date();
        if (Number.isNaN(date.getTime())) {
            return "—";
        }
        const numberLocale = resolveLocale();
        if (!timeFormatter || timeFormatterLocale !== numberLocale) {
            timeFormatterLocale = numberLocale;
            try {
                timeFormatter = new Intl.DateTimeFormat(numberLocale, {
                    hour: "2-digit",
                    minute: "2-digit",
                });
            } catch {
                timeFormatterLocale = "en-US";
                timeFormatter = new Intl.DateTimeFormat("en-US", {
                    hour: "2-digit",
                    minute: "2-digit",
                });
            }
        }
        return timeFormatter.format(date);
    }

    function formatDuration(milliseconds) {
        const numericValue = Number(milliseconds);
        const safeMilliseconds = Number.isFinite(numericValue) ? numericValue : 0;
        const totalSeconds = Math.max(0, Math.round(safeMilliseconds / 1000));
        if (totalSeconds < 60) {
            return `${totalSeconds} ${t("seconds", "s")}`;
        }
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return seconds
            ? `${minutes} ${t("minutes", "min")} ${seconds} ${t("seconds", "s")}`
            : `${minutes} ${t("minutes", "min")}`;
    }

    function createMeta(value) {
        const meta = document.createElement("div");
        meta.className = "message-meta";
        meta.textContent = value;
        return meta;
    }

    const FILE_META = {
        js: { icon: "JS", color: "yellow" },
        jsx: { icon: "JSX", color: "yellow" },
        mjs: { icon: "MJS", color: "yellow" },
        cjs: { icon: "CJS", color: "yellow" },
        ts: { icon: "TS", color: "blue" },
        tsx: { icon: "TSX", color: "blue" },
        c: { icon: "C", color: "blue" },
        h: { icon: "H", color: "blue" },
        cpp: { icon: "C++", color: "blue" },
        css: { icon: "CSS", color: "purple" },
        less: { icon: "LESS", color: "purple" },
        kt: { icon: "KT", color: "purple" },
        scss: { icon: "SCSS", color: "pink" },
        sass: { icon: "SASS", color: "pink" },
        html: { icon: "HTML", color: "orange" },
        htm: { icon: "HTML", color: "orange" },
        rs: { icon: "RS", color: "orange" },
        swift: { icon: "SWIFT", color: "orange" },
        go: { icon: "GO", color: "cyan" },
        sql: { icon: "SQL", color: "cyan" },
        py: { icon: "PY", color: "green" },
        cs: { icon: "C#", color: "green" },
        sh: { icon: "SH", color: "green" },
        bash: { icon: "SH", color: "green" },
        zsh: { icon: "SH", color: "green" },
        vue: { icon: "VUE", color: "green" },
        svelte: { icon: "SV", color: "orange" },
        rb: { icon: "RB", color: "red" },
        java: { icon: "JAVA", color: "red" },
        php: { icon: "PHP", color: "indigo" },
        json: { icon: "{}", color: "gray" },
        md: { icon: "MD", color: "gray" },
        xml: { icon: "XML", color: "gray" },
        yaml: { icon: "YML", color: "red" },
        yml: { icon: "YML", color: "red" },
        toml: { icon: "TOML", color: "gray" },
    };

    function getFileMeta(fileName) {
        if (typeof fileName !== "string" || !fileName.trim()) {
            return { icon: "FILE", color: "gray" };
        }
        const normalizedName = fileName.trim();
        const dotIndex = normalizedName.lastIndexOf(".");
        const extension =
            dotIndex > 0 && dotIndex < normalizedName.length - 1
                ? normalizedName.slice(dotIndex + 1).toLowerCase()
                : "";
        return (
            FILE_META[extension] || {
                icon: extension ? extension.toUpperCase().slice(0, 3) : "FILE",
                color: "gray",
            }
        );
    }

    function getFileIcon(fileName) {
        return getFileMeta(fileName).icon;
    }

    function getFileIconColor(fileName) {
        return getFileMeta(fileName).color;
    }

    async function copyText(button, text) {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.style.position = "fixed";
            textarea.style.left = "-9999px";
            textarea.style.top = "0";
            textarea.setAttribute("aria-hidden", "true");
            const activeElement = document.activeElement;
            const selection = window.getSelection();
            const ranges = [];
            if (selection) {
                for (let index = 0; index < selection.rangeCount; index++) {
                    ranges.push(selection.getRangeAt(index).cloneRange());
                }
            }
            document.body.appendChild(textarea);
            try {
                textarea.select();
                document.execCommand("copy");
            } finally {
                textarea.remove();
                if (selection) {
                    selection.removeAllRanges();
                    for (const range of ranges) {
                        selection.addRange(range);
                    }
                }
                if (activeElement instanceof HTMLElement) {
                    activeElement.focus();
                }
            }
        }
        button.classList.add("copied");
        button.title = t("copied", "Copied");
        button.setAttribute("aria-label", t("copied", "Copied"));
        if (button.dataset.copyTimer) {
            clearTimeout(Number(button.dataset.copyTimer));
        }
        button.dataset.copyTimer = String(
            setTimeout(() => {
                button.classList.remove("copied");
                const labelKey = button.dataset.copyLabelKey || "copy";
                const fallbackLabel = button.dataset.copyFallbackLabel || "Copy answer";
                button.title = t(labelKey, fallbackLabel);
                button.setAttribute("aria-label", t(labelKey, fallbackLabel));
                delete button.dataset.copyTimer;
            }, COPY_FEEDBACK_MS),
        );
    }

    function createCopyButton(text, labelKey = "copy", fallbackLabel = "Copy answer") {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "copy-btn";
        button.dataset.copyLabelKey = labelKey;
        button.dataset.copyFallbackLabel = fallbackLabel;
        button.title = t(labelKey, fallbackLabel);
        button.setAttribute("aria-label", t(labelKey, fallbackLabel));
        button.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
                <path fill-rule="evenodd" d="M4 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1zM2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1z"/>
            </svg>`;
        button.addEventListener("click", () => void copyText(button, text));
        return button;
    }

    function appendInlineMarkdown(parent, text) {
        const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
        let cursor = 0;
        let match;
        while ((match = pattern.exec(text)) !== null) {
            if (match.index > cursor) {
                parent.appendChild(document.createTextNode(text.slice(cursor, match.index)));
            }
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
        if (cursor < text.length) {
            parent.appendChild(document.createTextNode(text.slice(cursor)));
        }
    }

    function renderMarkdownProse(container, text) {
        const lines = text.trim().split(/\r?\n/);
        let list = null;
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) {
                list = null;
                continue;
            }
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
                if (!list || list.tagName !== "UL") {
                    list = document.createElement("ul");
                    container.appendChild(list);
                }
                const item = document.createElement("li");
                appendInlineMarkdown(item, unordered[1]);
                list.appendChild(item);
                continue;
            }
            const ordered = line.match(/^(\d+)[.)]\s+(.*)$/);
            if (ordered) {
                if (!list || list.tagName !== "OL") {
                    list = document.createElement("ol");
                    container.appendChild(list);
                }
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

        if (role === "user" || error) {
            bubble.appendChild(createMeta(formatTime(metadata?.timestamp)));
        }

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
            if (prose.trim()) {
                renderMarkdownProse(bubble, prose);
            }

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
        if (remainingText.trim()) {
            renderMarkdownProse(bubble, remainingText);
        }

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

        if (
            metadata?.model ||
            metadata?.tokens !== undefined ||
            metadata?.cost !== undefined ||
            metadata?.duration
        ) {
            const details = [];
            if (metadata.timestamp) details.push(formatTime(metadata.timestamp));
            if (metadata.model) details.push(metadata.model);
            if (metadata.tokens !== undefined) details.push(`${metadata.tokens} ${t("tokens", "tokens")}`);
            if (
                metadata.promptTokens !== undefined ||
                metadata.completionTokens !== undefined ||
                metadata.cachedTokens !== undefined
            ) {
                details.push(
                    `in ${Number(metadata.promptTokens) || 0} · out ${Number(metadata.completionTokens) || 0} · cached ${Number(metadata.cachedTokens) || 0}`,
                );
            }
            if (typeof metadata.cost === "string" && metadata.cost.trim()) details.push(metadata.cost);
            if (metadata.duration) details.push(metadata.duration);
            footer.appendChild(createMeta(details.join(" · ")));
        }
        bubble.appendChild(footer);

        messages.appendChild(block);
        scrollToBottomIfNear();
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
        loading.innerHTML = `<span class="loading-dot"></span><span id="loadingStatus">${t("loadingAnswer", "Thinking")}</span><span id="loadingElapsed"></span>`;

        const elapsedEl = document.getElementById("loadingElapsed");
        const statusEl = document.getElementById("loadingStatus");
        loadingTimer = setInterval(() => {
            elapsedEl.textContent = ` · ${formatDuration(Date.now() - loadingStartedAt)}`;
        }, 1000);
        loadingStatusTimer = setTimeout(() => {
            statusEl.textContent = t("loadingAnswer", "Thinking");
            loadingStatusTimer = setTimeout(() => {
                statusEl.textContent = t("answering", "Responding");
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
            postMessage({ type: MESSAGE_TYPES.cancel });
            return;
        }
        if (isComposing) {
            return;
        }
        const value = questionEl.value.trim();
        if (!value) {
            return;
        }
        postMessage({
            type: MESSAGE_TYPES.send,
            request: { question: value, mode: state.activeMode },
        });
        questionEl.value = "";
        resizeQuestion();
        syncSendState();
        scrollChatToBottom();
    }

    let isLoading = false;
    let isComposing = false;

    const isBlank = () => questionEl.value.trim().length === 0;

    function syncSendState() {
        if (isLoading) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = stopIcon;
            sendBtn.classList.add("stop");
            const stopLabel = t("stop", "Stop response");
            sendBtn.title = stopLabel;
            sendBtn.dataset.tooltip = stopLabel;
            sendBtn.setAttribute("aria-label", stopLabel);
            return;
        }
        sendBtn.innerHTML = sendIcon;
        sendBtn.classList.remove("stop");
        delete sendBtn.dataset.tooltip;
        sendBtn.title = t("send", "Send");
        sendBtn.setAttribute("aria-label", t("send", "Send"));
        sendBtn.disabled = isBlank() || isLoading || isComposing;
    }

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
            row.addEventListener("mousedown", (event) => {
                event.preventDefault();
                applySlashCommand(item);
            });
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

    questionEl.addEventListener("input", () => {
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
    questionEl.addEventListener("compositionstart", () => {
        isComposing = true;
        syncSendState();
    });
    questionEl.addEventListener("compositionend", () => {
        isComposing = false;
        resizeQuestion();
        syncSendState();
    });

    resizeQuestion();
    syncSendState(); // Send button disabled initially if blank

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

    sendBtn.addEventListener("click", send);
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
        if (message.type === "pendingEditsUpdated") {
            renderPendingEdits(message);
        }
        if (message.type === "hydrate") {
            clearSessionSearchTimer();
            sessionSearch.value = "";
            if (Array.isArray(message.models)) {
                state.models = message.models.filter((model) => model && typeof model === "object");
            }
            if (message.activeModel) {
                state.activeModel = message.activeModel;
            }
            if (message.locale === "ru" || message.locale === "en") {
                state.locale = message.locale;
            }
            if (message.i18n && typeof message.i18n === "object" && !Array.isArray(message.i18n)) {
                state.i18n = message.i18n;
                applyTranslations();
            }
            const hydratedMaxTokens = Number.parseInt(message.maxTokens, 10);
            const hydratedMaxContextTokens = Number.parseInt(message.maxContextTokens, 10);
            const hydratedMaxAgentIterations = Number.parseInt(message.maxAgentIterations, 10);
            const hydratedSessionMaxAgentIterations = Number.parseInt(message.sessionMaxAgentIterations, 10);
            const hydratedSessionMaxAgentIterationsOverride = Number.parseInt(
                message.sessionMaxAgentIterationsOverride,
                10,
            );
            if (Number.isFinite(hydratedMaxTokens) && hydratedMaxTokens >= 1) {
                state.maxTokens = hydratedMaxTokens;
            }
            if (Number.isFinite(hydratedMaxContextTokens) && hydratedMaxContextTokens >= 100) {
                state.maxContextTokens = hydratedMaxContextTokens;
            }
            if (Number.isFinite(hydratedMaxAgentIterations) && hydratedMaxAgentIterations >= 1) {
                state.maxAgentIterations = Math.min(32, hydratedMaxAgentIterations);
            }
            if (
                Number.isFinite(hydratedSessionMaxAgentIterations) &&
                hydratedSessionMaxAgentIterations >= 1
            ) {
                state.sessionMaxAgentIterations = Math.min(32, hydratedSessionMaxAgentIterations);
            } else {
                state.sessionMaxAgentIterations = state.maxAgentIterations;
            }
            state.sessionMaxAgentIterationsOverride =
                Number.isFinite(hydratedSessionMaxAgentIterationsOverride) &&
                    hydratedSessionMaxAgentIterationsOverride >= 1
                    ? Math.min(32, hydratedSessionMaxAgentIterationsOverride)
                    : null;
            updateLimitLabels();
            if (message.activeModel) {
                renderModels(state.models, message.activeModel);
            }
            const hydratedEffort = ALLOWED_REASONING_EFFORTS.includes(message.reasoningEffort)
                ? message.reasoningEffort
                : "auto";
            state.activeReasoningEffort = hydratedEffort;
            reasoningEffortSelect.value = hydratedEffort;
            saveReasoningEffortState(hydratedEffort);
            if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
            pendingReasoningEffort = null;
            pendingReasoningTimer = null;
            renderSessions(message.sessions || [], message.activeSessionId || "");
            const hydratedMode =
                message.activeChatMode === "agent" || message.activeChatMode === "agent-readonly"
                    ? message.activeChatMode
                    : "ask";
            setActiveMode(hydratedMode);
            messages.replaceChildren();
            for (const historyMessage of message.messages || []) {
                if (historyMessage.role === "user" || historyMessage.role === "assistant") {
                    addMessage(historyMessage.role, historyMessage.content, false, historyMessage.metadata);
                }
            }
            scrollChatToBottom();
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
            scrollChatToBottom();
        }
        if (message.type === "agentStatus") {
            if (!agentStatusElement) {
                agentStatusElement = document.createElement("div");
                agentStatusElement.className = "agent-status";
                messages.appendChild(agentStatusElement);
            }
            agentStatusElement.textContent = String(message.text || "");
            scrollChatToBottom();
        }
        if (message.type === "toolPermissionRequest") {
            const actionBar = document.getElementById("composerActionBar");
            actionBar?.replaceChildren();
            const card = document.createElement("div");
            card.className = "tool-permission-card";
            const title = document.createElement("div");
            title.className = "tool-permission-title";
            title.textContent = `${t("permissionTitle", "Permission")}: ${String(message.name || "")}`;
            const detail = document.createElement("div");
            detail.className = "tool-permission-detail";
            if (message.name === "request_budget_increase") {
                let budgetDetail = "";
                try {
                    const args = JSON.parse(String(message.arguments || "{}"));
                    budgetDetail =
                        `${t("budgetIncreaseDetail", "Increase by")} ` +
                        `+${Number(args.additionalIterations) || 0} ${t("budgetIncreaseIterations", "iterations")} ` +
                        `${t("and", "and")} ` +
                        `+${Number(args.additionalResponseTokens) || 0} ${t("budgetIncreaseTokens", "tokens")}`;
                    if (typeof args.reason === "string" && args.reason.trim()) {
                        budgetDetail += `\n${args.reason.trim()}`;
                    }
                } catch {
                    budgetDetail = t("budgetIncreaseFallback", "Increase limits to complete the agent task");
                }
                detail.textContent = budgetDetail;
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
                    postMessage({
                        type: MESSAGE_TYPES.toolPermissionResponse,
                        requestId: String(message.requestId || ""),
                        decision,
                    });
                    card.remove();
                    if (actionBar) {
                        actionBar.hidden = true;
                        actionBar.replaceChildren();
                    }
                });
                actions.appendChild(button);
            };
            addButton(t("allowOnce", "Allow"), "allow");
            addButton(t("allowAll", "Allow all in this chat"), "allow_all");
            addButton(t("deny", "Deny"), "deny");
            card.append(title, detail, actions);
            if (actionBar) {
                actionBar.appendChild(card);
                actionBar.hidden = false;
            }
            scrollChatToBottom();
        }
        if (message.type === "agentTool") {
            if (!agentStatusElement) {
                agentStatusElement = document.createElement("div");
                agentStatusElement.className = "agent-status";
                messages.appendChild(agentStatusElement);
            }
            const label =
                message.phase === "call"
                    ? `${t("agentCalling", "Calling")} ${String(message.name || "")}`
                    : `${message.ok ? t("agentFinished", "Finished") : t("agentFailed", "Failed")
                    } ${String(message.name || "")}`;
            agentStatusElement.textContent = label;
            scrollChatToBottom();
        }
        if (message.type === "message") {
            if (message.role === "assistant" && streamingAssistantRow) {
                streamingAssistantRow.remove();
                streamingAssistantRow = null;
            }
            addMessage(message.role, message.text, false, message.metadata);
            scrollChatToBottom();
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
                scrollChatToBottom();
            }

            const container = streamingAssistantRow.querySelector(".thinking-container");
            const textEl = streamingAssistantRow.querySelector(".stream-text");
            const reasoningText = (message.reasoning || "").trim();

            if (reasoningText && !message.text) {
                const steps = reasoningText.split(/\n{2,}/).filter(Boolean);
                const currentStep = steps[steps.length - 1] || "";
                const getStepTitle = (step) => {
                    const firstLine = step
                        .split(/\r?\n/, 1)[0]
                        .replace(/^[#*\-\s]+/, "")
                        .trim();
                    if (!firstLine) {
                        return t("thinkingTitle", "Thinking");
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
            scrollChatToBottom();
        }
        if (message.type === "modelsUpdated") {
            state.models = Array.isArray(message.models)
                ? message.models.filter((model) => model && typeof model === "object")
                : [];
            state.activeModel = message.activeModel || state.activeModel;
            renderModels(state.models, message.activeModel || "");
        }
        if (message.type === "limitsUpdated") {
            const updatedMaxTokens = Number.parseInt(message.maxTokens, 10);
            const updatedMaxContextTokens = Number.parseInt(message.maxContextTokens, 10);
            const updatedMaxAgentIterations = Number.parseInt(message.maxAgentIterations, 10);
            const updatedSessionMaxAgentIterations = Number.parseInt(message.sessionMaxAgentIterations, 10);
            const updatedSessionMaxAgentIterationsOverride = Number.parseInt(
                message.sessionMaxAgentIterationsOverride,
                10,
            );
            if (Number.isFinite(updatedMaxTokens) && updatedMaxTokens >= 1) state.maxTokens = updatedMaxTokens;
            if (Number.isFinite(updatedMaxContextTokens) && updatedMaxContextTokens >= 100) {
                state.maxContextTokens = updatedMaxContextTokens;
            }
            if (Number.isFinite(updatedMaxAgentIterations) && updatedMaxAgentIterations >= 1) {
                state.maxAgentIterations = Math.min(32, updatedMaxAgentIterations);
            }
            if (Number.isFinite(updatedSessionMaxAgentIterations) && updatedSessionMaxAgentIterations >= 1) {
                state.sessionMaxAgentIterations = Math.min(32, updatedSessionMaxAgentIterations);
            }
            state.sessionMaxAgentIterationsOverride =
                Number.isFinite(updatedSessionMaxAgentIterationsOverride) &&
                    updatedSessionMaxAgentIterationsOverride >= 1
                    ? Math.min(32, updatedSessionMaxAgentIterationsOverride)
                    : null;
            updateLimitLabels();
        }
        if (message.type === "configurationUpdated") {
            const updatedFontSize = normalizeFontSize(message.fontSize);
            state.fontSize = updatedFontSize;
            textareaMetrics = null;
            body.style.setProperty("--beget-chat-font-size", `${updatedFontSize}px`);
            body.style.setProperty("--beget-chat-font-family", normalizeFontFamily(message.fontFamily));
            const updatedChatWidth = Number.parseInt(String(message.width || "1200"), 10);
            body.style.setProperty(
                "--beget-chat-width",
                `${Number.isFinite(updatedChatWidth) ? Math.min(1200, Math.max(280, updatedChatWidth)) : 1200}px`,
            );
            if (message.locale === "ru" || message.locale === "en") {
                state.locale = message.locale;
            }
            if (message.i18n && typeof message.i18n === "object" && !Array.isArray(message.i18n)) {
                state.i18n = message.i18n;
                applyTranslations();
            }
            if (ALLOWED_REASONING_EFFORTS.includes(message.reasoningEffort)) {
                state.activeReasoningEffort = message.reasoningEffort;
                reasoningEffortSelect.value = state.activeReasoningEffort;
                saveReasoningEffortState(state.activeReasoningEffort);
                if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
                pendingReasoningEffort = null;
                pendingReasoningTimer = null;
            }
            resizeQuestion();
        }
        if (message.type === "sessionsUpdated") {
            clearSessionSearchTimer();
            renderSessions(message.sessions || [], message.activeSessionId || "");
        }
        if (message.type === "modelSelected") {
            state.activeModel = message.code || "";
            if (pendingModelTimer) clearTimeout(pendingModelTimer);
            pendingModelCode = null;
            pendingModelTimer = null;
            renderModels(state.models, message.code || "");
        }
        if (message.type === "reasoningEffortSelected") {
            state.activeReasoningEffort = ALLOWED_REASONING_EFFORTS.includes(message.effort)
                ? message.effort
                : "auto";
            reasoningEffortSelect.value = state.activeReasoningEffort;
            saveReasoningEffortState(state.activeReasoningEffort);
            if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
            pendingReasoningEffort = null;
            pendingReasoningTimer = null;
        }
        if (message.type === "error") {
            if (pendingModelCode) {
                state.activeModel = pendingModelCode.previousCode;
                pendingModelCode = null;
                if (pendingModelTimer) clearTimeout(pendingModelTimer);
                pendingModelTimer = null;
                renderModels(state.models, state.activeModel);
            }
            if (pendingReasoningEffort) {
                state.activeReasoningEffort = pendingReasoningEffort.previousEffort;
                reasoningEffortSelect.value = state.activeReasoningEffort;
                pendingReasoningEffort = null;
                if (pendingReasoningTimer) clearTimeout(pendingReasoningTimer);
                pendingReasoningTimer = null;
                saveReasoningEffortState(state.activeReasoningEffort);
            }
            addMessage("assistant", message.text, true);
            scrollChatToBottom();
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
                label.className = "ctx-pill-label";
                label.textContent = item.label;
                label.title = item.relPath ?? item.label;
                pill.appendChild(label);
                const remove = document.createElement("button");
                remove.type = "button";
                remove.className = "ctx-remove";
                remove.textContent = "×";
                remove.title = t("removeAttachment", "Remove attachment");
                remove.setAttribute("aria-label", t("removeAttachment", "Remove attachment"));
                remove.addEventListener("click", () => {
                    postMessage({ type: MESSAGE_TYPES.removeAttachment, id: item.id });
                });
                pill.appendChild(remove);
                extraBadges.appendChild(pill);
            }
        }
        if (message.type === "contextUpdate") {
            const label = typeof message.label === "string" ? message.label.trim() : "";
            const relPath = typeof message.relPath === "string" ? message.relPath.trim() : "";
            contextBadgeLabel.textContent = label;
            updateActiveBadgeState(label, message.selected, relPath || label);
            const fileName = (typeof message.fileName === "string" ? message.fileName : label).trim();
            contextBadgeIcon.textContent = getFileIcon(fileName);
            contextBadgeIcon.className = `context-badge-icon file-icon file-icon-${getFileIconColor(fileName)}`;
        }
    });
    postMessage({ type: MESSAGE_TYPES.ready });
})();
