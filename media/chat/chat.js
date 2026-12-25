(function () {
    /** @typedef {{ code: string, name?: string, inputPrice?: number, outputPrice?: number }} ChatModel */

    const core = window.BegetChat;
    const body = document.body;
    const {
        MESSAGE_TYPES,
        state,
        saveReasoningEffortState,
        saveDraftState,
        getSavedDraft,
        t,
        formatLimitValue,
        setAriaLabel,
        formatRoubles,
        postMessage,
        normalizeFontSize,
        normalizeFontFamily,
    } = core;
    const {
        SCROLL_NEAR_BOTTOM_PX,
        MAX_VISIBLE_LINES,
        ALLOWED_REASONING_EFFORTS,
        AGENT_STEP_ARGS_MAX_CHARS,
        AGENT_STEP_RESULT_MAX_CHARS,
        AGENT_STEPS_TOTAL_MAX_CHARS,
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
    // Live step list for the running agent request: same shape as the persisted
    // metadata.agentSteps, so rendererApi.renderAgentSteps can be reused for it.
    let liveAgentSteps = [];
    let liveAgentStepsElement = null;

    // Hard character cut mirroring the host-side truncateStepPayloadText helper.
    // The payload arrives already bounded, so the length check uses code points
    // and a second pass is a no-op: the marker is never appended twice.
    function truncateLiveStepText(text, maxChars) {
        if (typeof text !== "string") return "";
        const characters = Array.from(text);
        if (characters.length <= maxChars) return text;
        const marker = "\n[truncated]";
        return `${characters.slice(0, Math.max(0, maxChars - marker.length)).join("")}${marker}`;
    }

    // Approximate rendered size of a single step (header + payloads).
    function liveStepChars(step) {
        return String(step.name || "").length + String(step.args || "").length + String(step.result || "").length;
    }

    // Enforces the total budget of the live list: successful steps are dropped
    // first (oldest first), failed steps only as a last resort, and the step that
    // is currently being processed is never dropped. Errors therefore stay in the
    // bubble for the whole run.
    function trimLiveAgentSteps(keepId) {
        let total = 0;
        for (const step of liveAgentSteps) total += liveStepChars(step);
        const dropOrder = liveAgentSteps
            .map((step, index) => ({ step, index }))
            .sort((left, right) => {
                const leftRank = left.step.status === "ok" ? 0 : 1;
                const rightRank = right.step.status === "ok" ? 0 : 1;
                return leftRank - rightRank || left.index - right.index;
            });
        for (const { step } of dropOrder) {
            if (total <= AGENT_STEPS_TOTAL_MAX_CHARS) break;
            if (step.id === keepId) continue;
            const index = liveAgentSteps.indexOf(step);
            if (index < 0) continue;
            total -= liveStepChars(step);
            liveAgentSteps.splice(index, 1);
        }
    }

    // A call id maps to exactly one step. A repeated call of a finished id reopens
    // that very step, so a retry never takes an extra slot of the budget: it only
    // bumps the attempt counter the header renders as "retry #N".
    function findLiveStepIndex(id) {
        for (let index = liveAgentSteps.length - 1; index >= 0; index -= 1) {
            if (liveAgentSteps[index].id === id) return index;
        }
        return -1;
    }

    // Accumulates the live agentTool events into a renderable step list.
    function appendLiveAgentStep(message) {
        const id = String(message.id || "");
        if (!id) return;
        const index = findLiveStepIndex(id);
        if (message.phase === "call") {
            if (index < 0) {
                liveAgentSteps.push({
                    id,
                    name: String(message.name || ""),
                    args: truncateLiveStepText(message.args, AGENT_STEP_ARGS_MAX_CHARS),
                    status: "running",
                    startedAt: Date.now(),
                });
            } else {
                // Reopened step: the previous attempt is replaced, the counter keeps
                // the fact that the same call was issued again.
                const step = liveAgentSteps[index];
                step.name = String(message.name || "");
                step.args = truncateLiveStepText(message.args, AGENT_STEP_ARGS_MAX_CHARS);
                step.status = "running";
                step.attempt = (Number(step.attempt) || 1) + 1;
                step.startedAt = Date.now();
                delete step.result;
                delete step.finishedAt;
            }
        } else {
            if (index < 0) return;
            const step = liveAgentSteps[index];
            step.status = message.ok ? "ok" : "error";
            step.result = truncateLiveStepText(message.content, AGENT_STEP_RESULT_MAX_CHARS);
            step.finishedAt = Date.now();
        }
        trimLiveAgentSteps(id);
        const details = rendererApi.renderAgentSteps({ agentSteps: liveAgentSteps.slice() });
        if (!details) return;
        // The renderer rebuilds the list element on every tool event, so the
        // collapsed state has to be carried over explicitly. Only the first list of
        // a run is expanded automatically: a list the user collapsed stays closed.
        if (liveAgentStepsElement) {
            details.open = liveAgentStepsElement.open;
        } else {
            details.open = true;
        }
        liveAgentStepsElement = details;
        anchorLiveAgentSteps(details);
    }

    // The live step list belongs to the streaming assistant bubble; the transcript
    // is only a fallback for the case when the bubble does not exist yet.
    function anchorLiveAgentSteps(details) {
        const slot = rendererApi.getStreamingSlot("agent-steps-slot");
        if (slot) {
            slot.replaceChildren(details);
            return;
        }
        // appendChild both moves a detached node and re-parents a connected one, so
        // repeated updates never duplicate the list.
        messages.appendChild(details);
    }

    // The status line is a transient element: it must never survive the request
    // it belongs to, otherwise a stale label stays above the transcript.
    function clearAgentStatus() {
        if (agentStatusElement) {
            agentStatusElement.remove();
            agentStatusElement = null;
        }
    }

    function getAgentStatusElement() {
        if (!agentStatusElement) {
            agentStatusElement = document.createElement("div");
            agentStatusElement.className = "agent-status";
        }
        // Re-anchor after a full transcript re-render dropped the transient node,
        // preferring the status slot of the streaming assistant bubble.
        if (!agentStatusElement.isConnected) {
            const slot = rendererApi.getStreamingSlot("agent-status-slot");
            if (slot) {
                slot.replaceChildren(agentStatusElement);
            } else {
                messages.appendChild(agentStatusElement);
            }
        }
        return agentStatusElement;
    }

    // Called by the renderer when the streaming bubble is created: the transient
    // run UI is moved from the transcript into the freshly created slots.
    function reanchorLiveRunUi() {
        // Lookup only, never creation: this callback fires from inside the bubble
        // factory, so getStreamingSlot() here would re-enter it (a slot without a
        // bubble implicitly creates one) and recurse.
        if (agentStatusElement) {
            const statusSlot = rendererApi.getExistingStreamingSlot("agent-status-slot");
            if (statusSlot) statusSlot.replaceChildren(agentStatusElement);
        }
        if (liveAgentStepsElement) {
            const stepsSlot = rendererApi.getExistingStreamingSlot("agent-steps-slot");
            if (stepsSlot) stepsSlot.replaceChildren(liveAgentStepsElement);
        }
    }

    function resetLiveAgentSteps() {
        liveAgentSteps = [];
        clearAgentStatus();
        if (liveAgentStepsElement) {
            liveAgentStepsElement.remove();
            liveAgentStepsElement = null;
        }
    }
    const pendingEditsPanel = document.getElementById("pendingEditsPanel");
    const pendingEditsToggle = document.getElementById("pendingEditsToggle");
    const pendingEditsChevron = document.getElementById("pendingEditsChevron");
    const pendingEditsTitle = document.getElementById("pendingEditsTitle");
    const pendingEditsList = document.getElementById("pendingEditsList");
    const applyAllEditsBtn = document.getElementById("applyAllEdits");
    const discardAllEditsBtn = document.getElementById("discardAllEdits");
    const composerActionBar = document.getElementById("composerActionBar");
    const activeBadge = document.getElementById("activeBadge");
    const contextBadgeLabel = document.getElementById("contextBadgeLabel");
    const contextBadgeIcon = document.getElementById("contextBadgeIcon");
    const addContextBtn = document.getElementById("addContextBtn");
    const attachmentMenu = document.getElementById("attachmentMenu");
    const extraBadges = document.getElementById("extraBadges");
    let lastActiveBadgeSelected = true;
    let lastActiveBadgeTooltip = "";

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
        ["composerActionBar", composerActionBar],
    ]);
    const missingIds = [...requiredElements].filter(([, element]) => !element).map(([id]) => id);
    if (missingIds.length > 0) {
        console.error("Beget AI chat: missing required DOM elements:", missingIds);
        return;
    }

    const rendererApi = core.initRenderer({
        core,
        elements: {
            messages,
            pendingEditsPanel,
            pendingEditsToggle,
            pendingEditsChevron,
            pendingEditsTitle,
            pendingEditsList,
            applyAllEditsBtn,
            discardAllEditsBtn,
            composerActionBar,
        },
        callbacks: {
            scrollToBottomIfNear,
            scrollChatToBottom,
            onStreamingAssistantCreated: reanchorLiveRunUi,
        },
    });

    function updateLimitLabels() {
        const responseLabel = t("maximumResponseLength", "Answer");
        const contextLabel = t("maximumContextLength", "Context");
        const defaultLabel = t("defaultMaxAgentIterations", "Std");
        const sessionLabel = t("sessionMaxAgentIterations", "Sess");
        tokensLimitLabel.textContent = t("tokensLimit", "Tokens");
        iterationsLimitLabel.textContent = t("iterationsLimit", "Iterations");
        maxResponseLengthBtn.textContent = `${responseLabel}: ${formatLimitValue(state.maxTokens)}`;
        maxContextLengthBtn.textContent = `${contextLabel}: ${formatLimitValue(state.maxContextTokens)}`;
        // Effective session value always falls back to the default when no override is set.
        const sessionIterations = Number.isFinite(state.sessionMaxAgentIterations)
            ? state.sessionMaxAgentIterations
            : state.maxAgentIterations;
        const sessionIterationsInherited = state.sessionMaxAgentIterationsOverride === null;
        maxAgentIterationsDefaultBtn.textContent = `${defaultLabel}: ${state.maxAgentIterations}`;
        maxAgentIterationsSessionBtn.textContent = `${sessionLabel}: ${sessionIterations}`;
        maxAgentIterationsSessionBtn.dataset.inherited = sessionIterationsInherited ? "true" : "false";
        const tokensTitle = t("tokensLimitTitle", "tokens");
        maxResponseLengthBtn.title = `${responseLabel}: ${state.maxTokens} ${tokensTitle}`;
        maxContextLengthBtn.title = `${contextLabel}: ${state.maxContextTokens} ${tokensTitle}`;
        maxAgentIterationsDefaultBtn.title = `${defaultLabel}: ${state.maxAgentIterations}`;
        const sessionIterationsTitle = sessionIterationsInherited
            ? `${sessionLabel}: ${sessionIterations} (${t("inheritedFrom", "inherited from")} ${defaultLabel})`
            : `${sessionLabel}: ${sessionIterations}`;
        maxAgentIterationsSessionBtn.title = sessionIterationsTitle;
        maxAgentIterationsSessionBtn.setAttribute("aria-label", sessionIterationsTitle);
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
        rendererApi.updatePendingEditsLabels();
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

    // Initialize chat sessions API
    const sessionsApi = core.initSessions({
        core,
        elements: {
            body,
            sessionsToggle,
            sessionsPanel,
            sessionsList,
            sessionsCount,
            refreshSessions,
            sessionFilter,
            sessionPanelSearch,
            exportSessionPanel,
            renameSessionPanel,
            deleteSessionPanel,
            sessionSelect,
            newSessionBtn,
            deleteSessionBtn,
            renameSessionBtn,
            sessionSearch,
            exportSessionBtn,
        },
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
    window.addEventListener("blur", () => sessionsApi.clearSessionSearchTimer(), {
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
            sessionsApi.clearSessionSearchTimer();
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
                sessionsApi.clearSessionSearchTimer();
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
    // Pasted screenshots become image attachments: the clipboard exposes them as
    // image files, which are forwarded to the host as base64 data URLs.
    const MAX_PASTED_IMAGE_BYTES = 8 * 1024 * 1024;
    questionEl.addEventListener("paste", (event) => {
        const items = event.clipboardData ? event.clipboardData.items : null;
        if (!items) return;
        const files = [];
        for (const item of items) {
            if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
            const file = item.getAsFile();
            if (file && file.size <= MAX_PASTED_IMAGE_BYTES) {
                files.push(file);
            }
        }
        if (files.length === 0) return;
        event.preventDefault();
        files.forEach((file, index) => {
            const reader = new FileReader();
            reader.addEventListener("load", () => {
                if (typeof reader.result !== "string") return;
                postMessage({
                    type: MESSAGE_TYPES.pasteImage,
                    name: file.name || `screenshot-${index + 1}.png`,
                    mimeType: file.type || "image/png",
                    dataUrl: reader.result,
                });
            });
            reader.readAsDataURL(file);
        });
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
            elapsedEl.textContent = ` · ${rendererApi.formatDuration(Date.now() - loadingStartedAt)}`;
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
        saveDraftState("");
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
        saveDraftState(questionEl.value);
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

    // Restore the draft saved in the webview state, so an unsent question is not
    // lost when the view is re-created (hidden view, reload, etc.).
    const restoredDraft = getSavedDraft();
    if (restoredDraft) {
        questionEl.value = restoredDraft;
    }

    resizeQuestion();
    syncSendState(); // Send button disabled initially if blank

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
            rendererApi.renderPendingEdits(message);
        }
        if (message.type === "hydrate") {
            sessionsApi.clearSessionSearchTimer();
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
            sessionsApi.renderSessions(message.sessions || [], message.activeSessionId || "");
            const hydratedMode =
                message.activeChatMode === "agent" || message.activeChatMode === "agent-readonly"
                    ? message.activeChatMode
                    : "ask";
            setActiveMode(hydratedMode);
            resetLiveAgentSteps();
            // The transcript is rebuilt from scratch, so the reference to the
            // streaming bubble would point at a detached node afterwards.
            rendererApi.clearStreamingAssistant();
            messages.replaceChildren();
            for (const historyMessage of message.messages || []) {
                if (historyMessage.role === "user" || historyMessage.role === "assistant") {
                    rendererApi.addMessage(historyMessage.role, historyMessage.content, false, historyMessage.metadata);
                }
            }
            scrollChatToBottom();
        }
        if (message.type === "loading") {
            isLoading = message.loading;
            if (message.loading) {
                resetLiveAgentSteps();
                loading.style.display = "flex";
                startLoadingIndicator();
            } else {
                stopLoadingIndicator();
                loading.style.display = "none";
                // A finished request must not leave its transient run UI behind:
                // the persisted metadata, the hydrated transcript or the error card
                // renders the final state instead of a stale "running" step list.
                resetLiveAgentSteps();
            }
            syncSendState();
            scrollChatToBottom();
        }
        if (message.type === "agentStatus") {
            getAgentStatusElement().textContent = String(message.text || "");
            scrollChatToBottom();
        }
        if (message.type === "toolPermissionRequest") {
            rendererApi.renderToolPermissionCard(message);
        }
        if (message.type === "agentTool") {
            // The live step list already renders the call together with its state,
            // so the status line is not touched here: a single call is shown once.
            appendLiveAgentStep(message);
            scrollChatToBottom();
        }
        if (message.type === "message") {
            rendererApi.clearStreamingAssistant();
            rendererApi.clearAllToolPermissionCards();
            // The final message carries the persisted step list in its metadata,
            // so the live list is dropped to avoid showing the steps twice.
            resetLiveAgentSteps();
            rendererApi.addMessage(message.role, message.text, false, message.metadata);
            scrollChatToBottom();
        }
        if (message.type === "assistantChunk") {
            rendererApi.updateStreamingAssistant(message);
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
            } else {
                // Cleared session override: fall back to the effective default value.
                state.sessionMaxAgentIterations = state.maxAgentIterations;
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
            sessionsApi.clearSessionSearchTimer();
            sessionsApi.renderSessions(message.sessions || [], message.activeSessionId || "");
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
            // The transient run UI must not survive the failed request, otherwise
            // the status line and the live steps stay next to the error message.
            resetLiveAgentSteps();
            // A partially streamed bubble is stale as well: the error card below
            // is the final answer of the failed request.
            rendererApi.clearStreamingAssistant();
            rendererApi.addMessage("assistant", message.text, true);
            scrollChatToBottom();
        }
        if (message.type === "attachmentsUpdated") {
            extraBadges.replaceChildren();
            for (const item of message.items || []) {
                const pill = document.createElement("div");
                pill.className = "ctx-pill";
                if (item.kind === "image") {
                    const icon = document.createElement("span");
                    icon.className = "ctx-pill-icon";
                    icon.setAttribute("aria-hidden", "true");
                    icon.textContent = "🖼";
                    pill.appendChild(icon);
                } else if (item.kind === "folder") {
                    const icon = document.createElement("span");
                    icon.className = rendererApi.getFolderIconClass();
                    icon.setAttribute("aria-hidden", "true");
                    pill.appendChild(icon);
                } else {
                    const icon = document.createElement("span");
                    icon.className = rendererApi.getFileIconClass(item.label);
                    // Unknown extensions keep the letter badge fallback
                    icon.textContent =
                        rendererApi.getFileGlyph(item.label) === "file"
                            ? rendererApi.getFileIcon(item.label)
                            : "";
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
            contextBadgeIcon.className = rendererApi.getFileIconClass(fileName);
            contextBadgeIcon.textContent =
                rendererApi.getFileGlyph(fileName) === "file" ? rendererApi.getFileIcon(fileName) : "";
        }
    });
    postMessage({ type: MESSAGE_TYPES.ready });
})();
