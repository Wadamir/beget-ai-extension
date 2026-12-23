import * as vscode from "vscode";

export {
	REVIEW_LOCALIZATION,
	ruTranslations,
	enTranslations,
	type WebviewTranslationKey,
} from "./localizationPure";
export type { WebviewLocale } from "./localizationPure";
import {
	enTranslations,
	joinDurationParts,
	ruTranslations,
	splitDurationSeconds,
} from "./localizationPure";
import type { WebviewTranslationKey } from "./localizationPure";
import type { WebviewLocale } from "./localizationPure";
export { joinDurationParts, splitDurationSeconds };
export type SlashPromptCommand = "explain" | "fix" | "tests" | "review";

export const REVIEW_PROMPT_RU =
	"Сделай прагматичное ревью выделенного кода или файла строго на русском языке. НЕ переписывай код целиком и НЕ придумывай гипотетические проблемы, стилистические придирки или экстремальные сценарии. Отмечай ТОЛЬКО реальные баги, которые сломают работу у обычного пользователя, утечки памяти или уязвимости. Ограничь каждый список максимум 3–5 самыми важными пунктами. Если критичных ошибок нет — так и напиши, не выдумывай их для заполнения раздела. Оформи ответ строго в виде трёх разделов:\n1. Что сделано хорошо (кратко)\n2. Реальные баги (только то, что реально сломается или приведёт к потере данных)\n3. Точечные улучшения (только если они заметно упростят код или UX, без переусложнения)";

export const REVIEW_PROMPT_EN =
	"Perform a pragmatic code review of the selected code or file. Do NOT rewrite the full code and do NOT invent hypothetical edge cases, style nitpicks, or extreme scenarios. Report ONLY real bugs that will break normal usage, memory leaks, or security vulnerabilities. Limit each list to at most 3–5 key points. If there are no critical bugs, explicitly state so instead of inventing them. Format your response strictly into three sections:\n1. Done well (briefly)\n2. Real bugs (only what will actually break or cause data loss)\n3. Targeted improvements (only if they noticeably simplify code or UX without over-engineering)";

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
			base: REVIEW_PROMPT_RU,
			withDetail: (detail) => `${REVIEW_PROMPT_RU}\n\nДополнительное требование: ${detail}`,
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
			base: REVIEW_PROMPT_EN,
			withDetail: (detail) => `${REVIEW_PROMPT_EN}\n\nAdditional requirement: ${detail}`,
		},
	},
};

export function buildSlashCommandPrompt(command: SlashPromptCommand, detail?: string): string {
	const template = SLASH_PROMPTS[getWebviewLocale()][command];
	const trimmedDetail = detail?.trim();
	return trimmedDetail ? template.withDetail(trimmedDetail) : template.base;
}

const webviewTranslations: Record<WebviewLocale, Record<WebviewTranslationKey, string>> = {
	ru: ruTranslations,
	en: enTranslations,
};

export function getWebviewLocale(): WebviewLocale {
	return vscode.env.language.toLowerCase().startsWith("ru") ? "ru" : "en";
}

export function getWebviewTranslations(): Record<WebviewTranslationKey, string> {
	return { ...webviewTranslations[getWebviewLocale()] };
}

export function isLocalizedDefaultChatTitle(title: string): boolean {
	return webviewTranslations.ru.newChat === title || webviewTranslations.en.newChat === title;
}

export function formatLocalizedDuration(milliseconds: number): string {
	const locale = getWebviewLocale();
	const strings = webviewTranslations[locale];
	return joinDurationParts(splitDurationSeconds(milliseconds), {
		hours: strings.hours,
		minutes: strings.minutes,
		seconds: strings.seconds,
	});
}
