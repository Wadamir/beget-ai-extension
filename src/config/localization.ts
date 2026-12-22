import * as vscode from "vscode";

export type WebviewLocale = "ru" | "en";
export type SlashPromptCommand = "explain" | "fix" | "tests" | "review";

const SLASH_PROMPTS: Record<
	WebviewLocale,
	Record<SlashPromptCommand, { base: string; withDetail: (detail: string) => string }>
> = {
	ru: {
		explain: {
			base: "Подробно объясни выделенный код или файл на русском языке.",
			withDetail: (detail) =>
				`Подробно объясни выделенный код или файл на русском языке. Дополнительный вопрос: ${detail}`,
		},
		fix: {
			base:
				"Найди и исправь ошибки в выделенном коде или файле. Комментарии и пояснения пиши на русском языке.",
			withDetail: (detail) =>
				`Найди и исправь ошибки в выделенном коде или файле. Дополнительное требование: ${detail}`,
		},
		tests: {
			base:
				"Напиши модульные (unit) тесты для выделенного кода или файла. Пояснения пиши на русском языке.",
			withDetail: (detail) =>
				`Напиши модульные (unit) тесты для выделенного кода или файла. Дополнительное требование: ${detail}`,
		},
		review: {
			base:
				"Сделай прагматичное ревью выделенного кода или файла строго на русском языке. НЕ переписывай код целиком и НЕ придумывай гипотетические проблемы, стилистические придирки или экстремальные сценарии. Отмечай ТОЛЬКО реальные баги, которые сломают работу у обычного пользователя, утечки памяти или уязвимости. Ограничь каждый список максимум 3–5 самыми важными пунктами. Если критичных ошибок нет — так и напиши, не выдумывай их для заполнения раздела. Оформи ответ строго в виде трёх разделов:\n1. Что сделано хорошо (кратко)\n2. Реальные баги (только то, что реально сломается или приведёт к потере данных)\n3. Точечные улучшения (только если они заметно упростят код или UX, без переусложнения)",
			withDetail: (detail) =>
				`Сделай прагматичное ревью выделенного кода или файла строго на русском языке. НЕ переписывай код целиком и НЕ придумывай гипотетические проблемы, стилистические придирки или экстремальные сценарии. Отмечай ТОЛЬКО реальные баги, которые сломают работу у обычного пользователя, утечки памяти или уязвимости. Ограничь каждый список максимум 3–5 самыми важными пунктами. Если критичных ошибок нет — так и напиши, не выдумывай их для заполнения раздела. Оформи ответ строго в виде трёх разделов:\n1. Что сделано хорошо (кратко)\n2. Реальные баги (только то, что реально сломается или приведёт к потере данных)\n3. Точечные улучшения (только если они заметно упростят код или UX, без переусложнения)\n\nДополнительное требование: ${detail}`,
		},
	},
	en: {
		explain: {
			base: "Explain the selected code or file in detail.",
			withDetail: (detail) =>
				`Explain the selected code or file in detail. Additional question: ${detail}`,
		},
		fix: {
			base: "Find and fix errors in the selected code or file.",
			withDetail: (detail) =>
				`Find and fix errors in the selected code or file. Additional requirement: ${detail}`,
		},
		tests: {
			base: "Write unit tests for the selected code or file.",
			withDetail: (detail) =>
				`Write unit tests for the selected code or file. Additional requirement: ${detail}`,
		},
		review: {
			base:
				"Perform a pragmatic code review of the selected code or file. Do NOT rewrite the full code and do NOT invent hypothetical edge cases, style nitpicks, or extreme scenarios. Report ONLY real bugs that will break normal usage, memory leaks, or security vulnerabilities. Limit each list to at most 3–5 key points. If there are no critical bugs, explicitly state so instead of inventing them. Format your response strictly into three sections:\n1. Done well (briefly)\n2. Real bugs (only what will actually break or cause data loss)\n3. Targeted improvements (only if they noticeably simplify code or UX without over-engineering)",
			withDetail: (detail) =>
				`Perform a pragmatic code review of the selected code or file. Do NOT rewrite the full code and do NOT invent hypothetical edge cases, style nitpicks, or extreme scenarios. Report ONLY real bugs that will break normal usage, memory leaks, or security vulnerabilities. Limit each list to at most 3–5 key points. If there are no critical bugs, explicitly state so instead of inventing them. Format your response strictly into three sections:\n1. Done well (briefly)\n2. Real bugs (only what will actually break or cause data loss)\n3. Targeted improvements (only if they noticeably simplify code or UX without over-engineering)\n\nAdditional requirement: ${detail}`,
		},
	},
};

export function buildSlashCommandPrompt(command: SlashPromptCommand, detail: string): string {
	const template = SLASH_PROMPTS[getWebviewLocale()][command];
	return detail ? template.withDetail(detail) : template.base;
}

const webviewTranslations: Record<WebviewLocale, Record<string, string>> = {
	ru: {
		loading: "Думаю...",
		loadingAnswer: "Думаю над ответом",
		thinkingTitle: "Мышление",
		answering: "Отвечаю",
		slashCommands: "Команды",
		message: "Сообщение",
		messagePlaceholder: "Поручите что угодно",
		manageModels: "Управление моделями",
		model: "Модель Beget AI",
		reasoningEffort: "Уровень рассуждений",
		reasoningAuto: "Авто",
		reasoningLow: "Низкий",
		reasoningMedium: "Средний",
		reasoningHigh: "Высокий",
		maximumResponseLength: "Ответ",
		maximumContextLength: "Контекст",
		tokensLimit: "Токены",
		iterationsLimit: "Итерации",
		defaultMaxAgentIterations: "Std",
		sessionMaxAgentIterations: "Sess",
		send: "Отправить",
		stop: "Остановить ответ",
		copy: "Скопировать ответ",
		copied: "Скопировано",
		copyCode: "Скопировать код",
		modeAsk: "Ask",
		modeAgent: "Agent",
		modeAgentReadOnly: "Agent read-only",
		applyDiff: "Применить (Diff)",
		insert: "Вставить",
		insertTitle: "Вставить фрагмент в курсор",
		insertAria: "Вставить фрагмент кода",
		tokens: "ток.",
		rememberDesc: "Запомнить постоянное правило",
		rulesDesc: "Показать сохраненные правила",
		explainDesc: "Подробно объяснить выделенный код или файл",
		fixDesc: "Найти и исправить ошибки в коде",
		testsDesc: "Написать unit-тесты для текущего кода",
		reviewDesc: "Провести прагматичное ревью кода",
		clearDesc: "Закрыть контекст и начать диалог заново",
		newChat: "Новый чат",
		deleteSession: "Удалить текущий чат",
		renameChat: "Переименовать чат",
		sessionTitle: "Список чатов",
		search: "Поиск",
		exportChat: "Экспортировать чат",
		sessions: "Сеансы",
		addContext: "Добавить контекст",
		removeAttachment: "Удалить вложение",
		activeContextDisabled: "Активный файл заблокирован для контекста чата",
		editedFilesSummary: "Изменено файлов",
		saveEditedFile: "Сохранить этот файл",
		revertEditedFile: "Отменить правку этого файла",
		permissionTitle: "Разрешение",
		budgetIncreaseDetail: "Увеличить на",
		budgetIncreaseIterations: "итераций",
		budgetIncreaseTokens: "токенов",
		budgetIncreaseFallback: "Увеличить лимиты для завершения работы агента",
		and: "и",
		noSessions: "Нет чатов",
		unpinSession: "Открепить",
		pinSession: "Закрепить",
		archiveSession: "Архивировать",
		allowOnce: "Разрешить один раз",
		allowAll: "Разрешить все в этом чате",
		deny: "Запретить",
		agentCalling: "Вызов",
		agentFinished: "Завершено",
		agentFailed: "Ошибка",
		tokensLimitTitle: "токенов",
		inheritedFrom: "унаследовано от",
		noModels: "Нет доступных моделей",
		deleteSessionRow: "Удалить чат",
		refreshSessions: "Обновить сеансы",
		filterSessions: "Фильтр сеансов",
		contextAndResponseLimits: "Ограничения контекста и ответа",
		maximumAgentIterations: "Максимальное количество итераций агента",
		applyAllEdits: "Сохранить все",
		discardAllEdits: "Отменить все",
		searchAttachments: "Поиск вложений",
		attachmentFiles: "Файлы...",
		attachmentFilesAndFolders: "Файлы и папки...",
		largeInsert: "Текст слишком большой для вставки.",
		largeDiff: "Предложенный код слишком большой для применения.",
		sessionPersistWarning:
			"История чата не сохранена. Возможно переполнено или временно недоступно хранилище.",
		seconds: "с",
		minutes: "мин",
	},
	en: {
		loading: "Thinking...",
		loadingAnswer: "Thinking about the answer",
		thinkingTitle: "Thinking process",
		answering: "Responding",
		slashCommands: "Slash commands",
		message: "Message",
		messagePlaceholder: "Ask me anything",
		manageModels: "Manage models",
		model: "Beget AI model",
		reasoningEffort: "Reasoning effort",
		reasoningAuto: "Auto",
		reasoningLow: "Low",
		reasoningMedium: "Medium",
		reasoningHigh: "High",
		maximumResponseLength: "Out",
		maximumContextLength: "Ctx",
		tokensLimit: "Tokens",
		iterationsLimit: "Iterations",
		defaultMaxAgentIterations: "Std",
		sessionMaxAgentIterations: "Sess",
		send: "Send",
		stop: "Stop response",
		copy: "Copy answer",
		copied: "Copied",
		copyCode: "Copy code",
		modeAsk: "Ask",
		modeAgent: "Agent",
		modeAgentReadOnly: "Agent read-only",
		applyDiff: "Apply (Diff)",
		insert: "Insert",
		insertTitle: "Insert snippet at the cursor",
		insertAria: "Insert code snippet",
		tokens: "tokens",
		rememberDesc: "Remember a persistent rule",
		rulesDesc: "Show saved rules",
		explainDesc: "Explain the selected code or file",
		fixDesc: "Find and fix errors in the code",
		testsDesc: "Write unit tests for the current code",
		reviewDesc: "Perform a pragmatic code review",
		clearDesc: "Close context and start a new conversation",
		newChat: "New chat",
		deleteSession: "Delete current chat",
		renameChat: "Rename chat",
		sessionTitle: "Chat sessions",
		search: "Search",
		exportChat: "Export chat",
		sessions: "Sessions",
		addContext: "Add context",
		removeAttachment: "Remove attachment",
		activeContextDisabled: "Active file is blocked from chat context",
		editedFilesSummary: "Changed files",
		saveEditedFile: "Save this file",
		revertEditedFile: "Revert this file",
		permissionTitle: "Permission",
		budgetIncreaseDetail: "Increase by",
		budgetIncreaseIterations: "iterations",
		budgetIncreaseTokens: "tokens",
		budgetIncreaseFallback: "Increase limits to complete the agent task",
		and: "and",
		noSessions: "No chat sessions",
		unpinSession: "Unpin",
		pinSession: "Pin",
		archiveSession: "Archive",
		allowOnce: "Allow",
		allowAll: "Allow all in this chat",
		deny: "Deny",
		agentCalling: "Calling",
		agentFinished: "Finished",
		agentFailed: "Failed",
		tokensLimitTitle: "tokens",
		inheritedFrom: "inherited from",
		noModels: "No models available",
		deleteSessionRow: "Delete chat",
		refreshSessions: "Refresh sessions",
		filterSessions: "Filter sessions",
		contextAndResponseLimits: "Context and response limits",
		maximumAgentIterations: "Maximum Agent iterations",
		applyAllEdits: "Save all",
		discardAllEdits: "Revert all",
		searchAttachments: "Search attachments",
		attachmentFiles: "Files...",
		attachmentFilesAndFolders: "Files and folders...",
		largeInsert: "The text is too large to insert.",
		largeDiff: "The proposed code is too large to apply.",
		sessionPersistWarning:
			"Chat history could not be saved. Storage may be full or temporarily unavailable.",
		seconds: "s",
		minutes: "min",
	},
};

export function getWebviewLocale(): WebviewLocale {
	return vscode.env.language.toLowerCase().startsWith("ru") ? "ru" : "en";
}

export function getWebviewTranslations(): Record<string, string> {
	return webviewTranslations[getWebviewLocale()];
}

export function formatLocalizedDuration(milliseconds: number): string {
	const locale = getWebviewLocale();
	const strings = webviewTranslations[locale];
	const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
	if (totalSeconds < 60) {
		return `${totalSeconds} ${strings.seconds}`;
	}
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds
		? `${minutes} ${strings.minutes} ${seconds} ${strings.seconds}`
		: `${minutes} ${strings.minutes}`;
}
