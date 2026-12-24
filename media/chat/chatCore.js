(function () {
    const vscode = acquireVsCodeApi();
    const body = document.body;
    if (!body) {
        console.error("Beget AI chat: document.body is not available.");
        return;
    }
    const SCROLL_NEAR_BOTTOM_PX = 32;
    const rawSearchDebounce = document.body.getAttribute("data-search-debounce-ms");
    if (!rawSearchDebounce || rawSearchDebounce === "{{SEARCH_DEBOUNCE_MS}}") {
        console.error("[beget-ai] Missing or unresolved SEARCH_DEBOUNCE_MS placeholder");
    }
    const parsedSearchDebounce =
        rawSearchDebounce && rawSearchDebounce.trim() !== "" ? Number(rawSearchDebounce) : Number.NaN;
    const SEARCH_DEBOUNCE_MS =
        Number.isInteger(parsedSearchDebounce) && parsedSearchDebounce >= 0
            ? parsedSearchDebounce
            : 150;
    const COPY_FEEDBACK_MS = 1500;
    // Agent step presentation limits, mirrored from src/config/limits.ts through
    // data-* attributes. They only bound what the chat bubble renders.
    function readAgentStepLimitAttribute(name, fallback, placeholder) {
        const raw = document.body.getAttribute(name);
        if (!raw || raw === placeholder) {
            console.error(`[beget-ai] Missing or unresolved ${name} placeholder`);
            return fallback;
        }
        const parsed = Number.parseInt(raw, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
    }
    const AGENT_STEP_ARGS_MAX_CHARS = readAgentStepLimitAttribute(
        "data-agent-step-args-max-chars",
        2000,
        "{{AGENT_STEP_ARGS_MAX_CHARS}}",
    );
    const AGENT_STEP_RESULT_MAX_CHARS = readAgentStepLimitAttribute(
        "data-agent-step-result-max-chars",
        4000,
        "{{AGENT_STEP_RESULT_MAX_CHARS}}",
    );
    // Total budget for the live step list, falling back to a multiple of the
    // per-step result limit when the placeholder is unavailable.
    const AGENT_STEPS_TOTAL_MAX_CHARS = readAgentStepLimitAttribute(
        "data-agent-steps-total-max-chars",
        AGENT_STEP_RESULT_MAX_CHARS * 4,
        "{{AGENT_STEPS_TOTAL_MAX_CHARS}}",
    );
    const MAX_VISIBLE_LINES = 11;
    const ALLOWED_REASONING_EFFORTS = ["auto", "low", "medium", "high"];
    const MIN_FONT_SIZE = 10;
    const MAX_FONT_SIZE = 24;
    const DEFAULT_FONT_SIZE = 13;
    const MESSAGE_TYPES = Object.freeze({
        ready: "ready",
        send: "send",
        cancel: "cancel",
        insert: "insert",
        applyDiff: "applyDiff",
        switchModel: "switchModel",
        setChatMode: "setChatMode",
        switchReasoningEffort: "switchReasoningEffort",
        switchSession: "switchSession",
        newSession: "newSession",
        deleteSession: "deleteSession",
        pinSession: "pinSession",
        archiveSession: "archiveSession",
        renameSession: "renameSession",
        searchSessions: "searchSessions",
        exportSession: "exportSession",
        manageModels: "manageModels",
        setMaxResponseLength: "setMaxResponseLength",
        setMaxContextLength: "setMaxContextLength",
        setMaxAgentIterations: "setMaxAgentIterations",
        openAttachmentMenu: "openAttachmentMenu",
        pickAttachment: "pickAttachment",
        pasteImage: "pasteImage",
        removeAttachment: "removeAttachment",
        applyAllEdits: "applyAllEdits",
        discardAllEdits: "discardAllEdits",
        applyPendingEdit: "applyPendingEdit",
        discardPendingEdit: "discardPendingEdit",
        previewPendingEdit: "previewPendingEdit",
        toolPermissionResponse: "toolPermissionResponse",
    });
    function normalizeFontSize(value) {
        const numericValue = Number.parseFloat(value);
        return Number.isFinite(numericValue) && numericValue > 0
            ? Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, numericValue))
            : DEFAULT_FONT_SIZE;
    }
    function normalizeFontFamily(value) {
        if (typeof value !== "string") return "var(--vscode-font-family)";
        const normalized = value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
        return normalized || "var(--vscode-font-family)";
    }
    let fontSize = normalizeFontSize(body.dataset.fontSize);
    const fontFamily = normalizeFontFamily(body.dataset.fontFamily);
    body.style.setProperty("--beget-chat-font-size", `${fontSize}px`);
    body.style.setProperty("--beget-chat-font-family", fontFamily);
    const chatWidth = Number.parseInt(body.dataset.chatWidth || "1200", 10);
    body.style.setProperty(
        "--beget-chat-width",
        `${Number.isFinite(chatWidth) ? Math.min(1200, Math.max(280, chatWidth)) : 1200}px`,
    );

    function parseJsonDataset(value, fallback) {
        try {
            return JSON.parse(value || "");
        } catch {
            return fallback;
        }
    }

    const parsedModels = parseJsonDataset(body.dataset.models, []);
    let models = Array.isArray(parsedModels)
        ? parsedModels.filter((model) => model && typeof model === "object")
        : [];
    let activeModel = body.dataset.activeModel || "";
    const savedState = vscode.getState() || {};
    const datasetReasoningEffort = ALLOWED_REASONING_EFFORTS.includes(body.dataset.reasoningEffort)
        ? body.dataset.reasoningEffort
        : "auto";
    let activeReasoningEffort = ALLOWED_REASONING_EFFORTS.includes(savedState.reasoningEffort)
        ? savedState.reasoningEffort
        : datasetReasoningEffort;
    function saveReasoningEffortState(effort) {
        vscode.setState({ ...(vscode.getState() || {}), reasoningEffort: effort });
    }
    // Unsent draft of the question textarea: persisted through the webview state
    // so it survives a webview re-creation (view hidden, window reload, etc.).
    function saveDraftState(text) {
        vscode.setState({
            ...(vscode.getState() || {}),
            draft: typeof text === "string" ? text : "",
        });
    }
    function getSavedDraft() {
        const saved = vscode.getState() || {};
        return typeof saved.draft === "string" ? saved.draft : "";
    }
    let activeMode = "ask";
    let locale = body.dataset.locale || "en";
    let maxTokens = Number.parseInt(body.dataset.maxTokens || "2000", 10);
    let maxContextTokens = Number.parseInt(body.dataset.maxContextTokens || "40000", 10);
    let maxAgentIterations = Number.parseInt(body.dataset.maxAgentIterations || "15", 10);
    let sessionMaxAgentIterations = maxAgentIterations;
    let sessionMaxAgentIterationsOverride = null;
    if (!Number.isFinite(maxTokens) || maxTokens < 1) maxTokens = 2000;
    if (!Number.isFinite(maxContextTokens) || maxContextTokens < 100) maxContextTokens = 40000;
    if (!Number.isFinite(maxAgentIterations) || maxAgentIterations < 1) maxAgentIterations = 15;
    maxAgentIterations = Math.min(32, maxAgentIterations);
    if (!Number.isFinite(sessionMaxAgentIterations) || sessionMaxAgentIterations < 1)
        sessionMaxAgentIterations = maxAgentIterations;
    sessionMaxAgentIterations = Math.min(32, sessionMaxAgentIterations);
    const parsedI18n = parseJsonDataset(body.dataset.i18n, {});
    const i18n =
        parsedI18n && typeof parsedI18n === "object" && !Array.isArray(parsedI18n) ? parsedI18n : {};

    const state = {
        models,
        activeModel,
        activeReasoningEffort,
        activeMode: "ask",
        locale,
        i18n,
        maxTokens,
        maxContextTokens,
        maxAgentIterations,
        sessionMaxAgentIterations,
        sessionMaxAgentIterationsOverride,
        fontSize,
    };

    function t(key, fallback) {
        if (Object.keys(state.i18n).length > 0 && !(key in state.i18n)) {
            console.warn("Beget AI chat: missing i18n key:", key);
        }
        const value = state.i18n[key];
        return typeof value === "string" && value ? value : fallback || key;
    }

    function formatLimitValue(value) {
        if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}m`;
        if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
        return String(value);
    }

    function setAriaLabel(element, key, fallback) {
        const label = t(key, fallback);
        element.title = label;
        element.setAttribute("aria-label", label);
    }

    let roublesFormatter = null;
    let roublesFormatterLocale = "";

    function resolveLocale() {
        const candidate = state.locale === "ru" ? "ru-RU" : state.locale || "en-US";
        try {
            const supported = Intl.NumberFormat.supportedLocalesOf([candidate], {
                localeMatcher: "best fit",
            });
            return supported[0] || "en-US";
        } catch {
            return "en-US";
        }
    }

    function formatRoubles(value) {
        const numericValue = Number(value);
        const safeValue = Number.isFinite(numericValue) ? numericValue : 0;
        const numberLocale = resolveLocale();
        if (!roublesFormatter || roublesFormatterLocale !== numberLocale) {
            roublesFormatterLocale = numberLocale;
            try {
                roublesFormatter = new Intl.NumberFormat(numberLocale, {
                    useGrouping: true,
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 4,
                });
            } catch {
                roublesFormatterLocale = "en-US";
                roublesFormatter = new Intl.NumberFormat("en-US", {
                    useGrouping: true,
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 4,
                });
            }
        }
        return roublesFormatter.format(safeValue);
    }

    /**
     * Payload posted to the extension host via `postMessage`.
     * Allowed `type` values come from MESSAGE_TYPES and are mirrored
     * in src/ui/chat/chatMessages.ts.
     * @typedef {{ type: string, [key: string]: unknown }} ChatWebviewMessage
     */

    /** @param {ChatWebviewMessage} message */
    function postMessage(message) {
        if (!Object.values(MESSAGE_TYPES).includes(message.type)) {
            console.error("Beget AI chat: unsupported message type", message.type);
            return;
        }
        try {
            vscode.postMessage(message);
        } catch (error) {
            console.error("Beget AI chat: failed to post message", message.type, error);
        }
    }

    window.BegetChat = {
        constants: {
            SCROLL_NEAR_BOTTOM_PX,
            SEARCH_DEBOUNCE_MS,
            AGENT_STEP_ARGS_MAX_CHARS,
            AGENT_STEP_RESULT_MAX_CHARS,
            AGENT_STEPS_TOTAL_MAX_CHARS,
            COPY_FEEDBACK_MS,
            MAX_VISIBLE_LINES,
            ALLOWED_REASONING_EFFORTS,
        },
        MESSAGE_TYPES,
        state,
        saveReasoningEffortState,
        saveDraftState,
        getSavedDraft,
        t,
        formatLimitValue,
        setAriaLabel,
        formatRoubles,
        resolveLocale,
        postMessage,
        normalizeFontSize,
        normalizeFontFamily,
    };
})();
