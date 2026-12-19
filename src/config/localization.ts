import * as vscode from "vscode";

export type WebviewLocale = "ru" | "en";

const webviewTranslations: Record<WebviewLocale, Record<string, string>> = {
	ru: {
		loading: "Думаю...",
		loadingAnswer: "Думаю над ответом",
		answering: "Отвечаю",
		slashCommands: "Команды",
		message: "Сообщение",
		messagePlaceholder: "Поручите что угодно",
		manageModels: "Управление моделями",
		model: "Модель Beget AI",
		send: "Отправить",
		stop: "Остановить ответ",
		copy: "Скопировать ответ",
		copied: "Скопировано",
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
		reviewDesc: "Провести аналитический review кода",
		clearDesc: "Закрыть контекст и начать диалог заново",
		newChat: "Новый чат",
		deleteSession: "Удалить текущий чат",
		sessionTitle: "Список чатов",
		sessionPersistWarning:
			"История чата не сохранена. Возможно переполнено или временно недоступно хранилище.",
		seconds: "с",
		minutes: "мин",
	},
	en: {
		loading: "Thinking...",
		loadingAnswer: "Thinking about the answer",
		answering: "Responding",
		slashCommands: "Slash commands",
		message: "Message",
		messagePlaceholder: "Ask me anything",
		manageModels: "Manage models",
		model: "Beget AI model",
		send: "Send",
		stop: "Stop response",
		copy: "Copy answer",
		copied: "Copied",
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
		reviewDesc: "Perform an analytical code review",
		clearDesc: "Close context and start a new conversation",
		newChat: "New chat",
		deleteSession: "Delete current chat",
		sessionTitle: "Chat sessions",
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
