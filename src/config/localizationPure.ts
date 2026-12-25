export type WebviewLocale = "ru" | "en";

export const ruTranslations = {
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
	permissionReasonCreate: "Создание нового файла",
	permissionReasonLabel: "Причина",
	permissionCommandWarning:
		"Команда выполняется в корне workspace и НЕ ограничена правилами доступа к файлам: она может прочитать любой доступный пользователю файл (например .env) и выйти в сеть. Переменные окружения дочернего процесса отфильтрованы по allowlist, но чёрный список опасных команд — только эвристика: решение принимаете вы.",
	permissionUnlistedBinaryWarning:
		"Команда запускает бинарь вне обычной цепочки сборки, и проверка по шаблонам его не подтверждает. Проверьте команду сами перед разрешением.",
	permissionDestructiveCommandWarning:
		"Команда может удалить или перезаписать данные. Это не блокировка, а предупреждение: проверьте, что удаляются именно нужные файлы, прежде чем разрешать.",
	permissionDestructiveCommandReason: "Причина",
	permissionEnvOverrideWarning:
		"Команда задаёт переменную окружения, которая меняет то, что реально выполнится (например NODE_OPTIONS, npm_config_*, GIT_SSH_COMMAND). Фильтр окружения такие присваивания не видит: шелл выставляет их сам. Проверьте значение перед разрешением.",
	permissionRedirectWarning:
		"Команда перенаправляет вывод в файл. Правила доступа к файлам покрывают только файловые инструменты, поэтому запись идёт с вашими правами и может изменить любой файл.",
	permissionGitOptionWarning:
		"Команда передаёт git опции, подменяющие репозиторий или его конфигурацию. Это не блокировка, но убедитесь, что опции указывают туда, куда вы ожидаете.",
	permissionComplexShellWarning:
		"Команда использует конструкции шелла (подстановки, подоболочки, обёртки), которые проверка по шаблонам проследить не может. Оценивайте её целиком сами.",
	permissionRedirectTargetLabel: "Файл",
	permissionGitOptionLabel: "Опция",
	permissionCommandOneTime:
		"Решение действует только на эту команду: следующий запуск снова запросит подтверждение. Запомнить её для всего чата нельзя — команда содержит шелл-конструкции или предупреждение проверки.",
	permissionCommandSessionNotice:
		"Если разрешить в этом чате, ровно эта строка команды больше не спросит подтверждение — пока не изменятся файлы проекта.",
	permissionCommandSessionApproved:
		"Такую же команду можно разрешить до конца чата: она простая и без предупреждений. Разрешение сбрасывается при правке скриптов, файлов сборки или смене содержимого workspace.",
	permissionCommandLabel: "Команда",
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
	agentSteps: "Шаги агента",
	agentStepCommand: "Команда",
	agentStepCopyCommand: "Скопировать команду",
	agentStepArgs: "Аргументы",
	agentStepResult: "Результат",
	agentStepRunning: "Выполняется",
	agentStepOk: "Готово",
	agentStepError: "Ошибка",
	agentStepsShowMore: "Показать ранние шаги",
	agentStepCopyArgs: "Скопировать аргументы",
	agentStepCopyResult: "Скопировать результат",
	agentStepsFailed: "Ошибок",
	agentStepsRunning: "Выполняется",
	agentStepRetry: "Повторный вызов",
	toolReadFile: "Чтение файла",
	toolProposeEdit: "Правка файла",
	toolGetDiagnostics: "Проверка ошибок",
	toolListFiles: "Список файлов",
	toolSearchText: "Поиск по тексту",
	toolRequestBudgetIncrease: "Запрос лимита",
	toolRunCommand: "Выполнение команды",
	toolHintWorkspace: "весь проект",
	toolHintEditReplace: "OldText -> NewText",
	toolHintEditAppend: "Дополнение",
	toolHintEditFull: "Full",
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
	hours: "ч",
	timeMinutesAgo: "{count} мин назад",
	timeHoursAgo: "{count} ч назад",
	timeDaysAgo: "{count} дн назад",
} as const;

export type WebviewTranslationKey = keyof typeof ruTranslations;

export const enTranslations: Record<WebviewTranslationKey, string> = {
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
	permissionReasonCreate: "Creating a new file",
	permissionReasonLabel: "Reason",
	permissionCommandWarning:
		"The command runs at the workspace root and is NOT limited by the file access rules: it can read any file the user can read (for example .env) and reach the network. Child process environment variables are filtered by an allowlist, but the dangerous-command list is heuristic only: the decision is yours.",
	permissionUnlistedBinaryWarning:
		"This command runs a binary outside the usual build tool chain, so the pattern guard could not vouch for it. Check the command yourself before allowing it.",
	permissionDestructiveCommandWarning:
		"This command can delete or overwrite data. It is a warning, not a block: check that exactly the intended files are affected before allowing it.",
	permissionDestructiveCommandReason: "Reason",
	permissionEnvOverrideWarning:
		"This command sets an environment variable that changes what actually runs (for example NODE_OPTIONS, npm_config_*, GIT_SSH_COMMAND). The environment filter cannot see inline assignments: the shell sets them itself. Check the value before allowing it.",
	permissionRedirectWarning:
		"The command redirects output to a file. The file access rules cover only the file tools, so the write uses your permissions and can change any file.",
	permissionGitOptionWarning:
		"The command passes git options that point it at another repository or override its configuration. This is a warning, not a block: make sure the options point where you expect.",
	permissionComplexShellWarning:
		"The command uses shell constructs (substitutions, subshells, wrappers) that the pattern guard cannot follow. Judge the whole command yourself.",
	permissionRedirectTargetLabel: "File",
	permissionGitOptionLabel: "Option",
	permissionCommandOneTime:
		"This decision applies to this command only: the next run asks for approval again. It cannot be remembered for the chat because the command uses shell constructs or was flagged by the guard.",
	permissionCommandSessionNotice:
		"If you allow it for this chat, exactly this command text will not ask again until the workspace files change.",
	permissionCommandSessionApproved:
		"The same command can be allowed for the rest of this chat: it is plain and not flagged. The approval is dropped when scripts, build files or the workspace content change.",
	permissionCommandLabel: "Command",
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
	agentSteps: "Agent steps",
	agentStepCommand: "Command",
	agentStepCopyCommand: "Copy command",
	agentStepArgs: "Arguments",
	agentStepResult: "Result",
	agentStepRunning: "Running",
	agentStepOk: "Done",
	agentStepError: "Failed",
	agentStepsShowMore: "Show earlier steps",
	agentStepCopyArgs: "Copy arguments",
	agentStepCopyResult: "Copy result",
	agentStepsFailed: "Failed",
	agentStepsRunning: "Running",
	agentStepRetry: "Retry",
	toolReadFile: "Reading file",
	toolProposeEdit: "Editing file",
	toolGetDiagnostics: "Checking diagnostics",
	toolListFiles: "Listing files",
	toolSearchText: "Searching text",
	toolRequestBudgetIncrease: "Requesting budget",
	toolRunCommand: "Running command",
	toolHintWorkspace: "whole project",
	toolHintEditReplace: "OldText -> NewText",
	toolHintEditAppend: "Append",
	toolHintEditFull: "Full",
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
	hours: "h",
	timeMinutesAgo: "{count}m ago",
	timeHoursAgo: "{count}h ago",
	timeDaysAgo: "{count}d ago",
};

export interface DurationParts {
	totalSeconds: number;
	hours: number;
	minutes: number;
	seconds: number;
}

// Keep in sync with formatDuration in media/chat/chatRenderer.js
export function splitDurationSeconds(milliseconds: number): DurationParts {
	const numericValue = Number(milliseconds);
	const safeMilliseconds = Number.isFinite(numericValue) ? numericValue : 0;
	const totalSeconds = Math.max(0, Math.round(safeMilliseconds / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const remainingAfterHours = totalSeconds % 3600;
	const minutes = Math.floor(remainingAfterHours / 60);
	const seconds = remainingAfterHours % 60;

	return { totalSeconds, hours, minutes, seconds };
}

export function joinDurationParts(
	parts: DurationParts,
	labels: { hours: string; minutes: string; seconds: string },
): string {
	const result: string[] = [];
	if (parts.hours > 0) result.push(`${parts.hours} ${labels.hours}`);
	if (parts.minutes > 0) result.push(`${parts.minutes} ${labels.minutes}`);
	if (parts.seconds > 0 || result.length === 0) {
		result.push(`${parts.seconds} ${labels.seconds}`);
	}
	return result.join(" ");
}

export const REVIEW_LOCALIZATION: Record<
	WebviewLocale,
	{
		noCodeFound: string;
		completeHeading: string;
		truncatedHeading: string;
		lineLabel: string;
		characterLabel: string;
		tokenLabel: string;
		kindLabels: Record<"selection" | "file" | "attachment", string>;
		truncatedLabel: string;
		analysisInstruction: (summary: string) => string;
	}
> = {
	ru: {
		noCodeFound: "Оценённый контекст: код не найден.",
		completeHeading: "Оценённый контекст (полный):",
		truncatedHeading: "Оценённый контекст (частично усечён):",
		lineLabel: "строк",
		characterLabel: "символов",
		tokenLabel: "токенов",
		kindLabels: { selection: "выделение", file: "файл целиком", attachment: "вложение" },
		truncatedLabel: "усечено",
		analysisInstruction: (summary) =>
			`Начни ответ с одной строки, в которой точно перечислены все проанализированные файлы в формате: "Проанализировано: chat.html (100 строк, 1230 символов), chat.css (200 строк, 3450 символов)". Если контекст был усечён, явно напиши об этом в той же первой строке. Не перечисляй файлы, которые отсутствуют в фактическом контексте ниже.\n\n${summary}`,
	},
	en: {
		noCodeFound: "Evaluated context: no code found.",
		completeHeading: "Evaluated context (complete):",
		truncatedHeading: "Evaluated context (partially truncated):",
		lineLabel: "lines",
		characterLabel: "characters",
		tokenLabel: "tokens",
		kindLabels: { selection: "selection", file: "full file", attachment: "attachment" },
		truncatedLabel: "truncated",
		analysisInstruction: (summary) =>
			`Start your response with one line that accurately lists every analyzed file using this format: "Analyzed: chat.html (100 lines, 1230 characters), chat.css (200 lines, 3450 characters)". If the context was truncated, state that explicitly in the same first line. Do not list files that are absent from the actual context below.\n\n${summary}`,
	},
};
