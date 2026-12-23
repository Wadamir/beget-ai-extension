(function () {
    const core = window.BegetChat;

    function initSessions(deps) {
        const { elements, core: c } = deps;
        const { MESSAGE_TYPES, state, t, postMessage } = c;
        const { SEARCH_DEBOUNCE_MS } = c.constants;
        const {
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
        } = elements;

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
                return t("timeMinutesAgo", "{count}m ago").replace("{count}", String(minutes));
            }
            if (elapsed < day) {
                const hours = Math.floor(elapsed / hour);
                return t("timeHoursAgo", "{count}h ago").replace("{count}", String(hours));
            }
            if (elapsed < 7 * day) {
                const days = Math.floor(elapsed / day);
                return t("timeDaysAgo", "{count}d ago").replace("{count}", String(days));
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

        return {
            renderSessions,
            setSessionsOpen,
            clearSessionSearchTimer,
            getActiveSessionId: () => activeSessionId,
            getRenderedSessions: () => renderedSessions,
        };
    }

    window.BegetChat = Object.assign(core || {}, { initSessions });
})();
