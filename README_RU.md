# Beget AI Extension

[English](README.md) | **Русский**

Расширение VS Code для работы с OpenAI-совместимым шлюзом Beget AI прямо из редактора.

## Возможности

- Боковая панель чата в Activity Bar VS Code
- Контекст выделенного кода или всего открытого файла
- Переключение моделей в чате и через настройки VS Code
- Безопасное хранение API-ключа в `SecretStorage` VS Code
- Команда **Объяснить с Beget AI** в контекстном меню редактора
- Команда **Fix with Beget** для замены выделенного кода
- Команда **Beget AI: Test Connection**
- Информация о токенах ответа в панели **Beget AI**
- Настраиваемый шрифт, ширина чата, endpoint, модель, лимит токенов и таймаут

## Установка

Установите зависимости:

```bash
npm install
npm run compile
```

Для отладки откройте папку проекта в VS Code и нажмите `F5`. Конфигурация запуска автоматически выполнит сборку.

Для сборки устанавливаемого пакета:

```bash
npm run package
```

Затем в VS Code откройте Extensions и выберите **Install from VSIX...** для файла `beget-ai-extension-0.1.2.vsix`.

## Настройка

Параметры доступны в **Settings → Extensions → Beget AI**:

- `begetAi.apiUrl`
- `begetAi.model`
- `begetAi.models`
- `begetAi.maxTokens`
- `begetAi.timeoutSeconds`
- `begetAi.chatFontSize`
- `begetAi.chatFontFamily`
- `begetAi.chatWidth`

API-ключ сохраняется безопасно через команду **Beget AI: Set API Key** в палитре команд.

Для локальной разработки можно скопировать шаблон:

```bash
cp .env.example .env
```

Поддерживаемые переменные fallback:

- `BEGET_AI_API_KEY`
- `BEGET_AI_API_URL`
- `BEGET_AI_MODEL`
- `BEGET_AI_MAX_TOKENS`
- `BEGET_AI_TIMEOUT_SECONDS`

Файл `.env` исключён из Git.

## Использование

1. Откройте панель Beget AI в Activity Bar или выполните **Beget AI: Open Chat**.
2. Выберите модель.
3. Введите вопрос в нижнюю область ввода.
4. Включите **Selected code**, чтобы передать выделенный фрагмент или весь файл.
5. Отправьте запрос кнопкой или клавишей `Enter`.
6. Нажмите **Insert**, чтобы вставить ответ в активный редактор.

В контекстном меню редактора доступны:

- **Объяснить с Beget AI** — задать вопрос по выделенному коду.
- **Fix with Beget** — предложить замену выделенного кода.

Команда **Beget AI: Test Connection** проверяет авторизацию и подключение к API.

## Команды

- `beget-ai.openChat`
- `beget-ai.askCode`
- `beget-ai.fixCode`
- `beget-ai.setApiKey`
- `beget-ai.testConnection`
- `beget-ai.selectModel`

Горячая клавиша: `Cmd+Alt+A` на macOS и `Ctrl+Alt+A` на Windows/Linux.

## Структура проекта

```text
media/chat/
  chat.html
  chat.css
  chat.js
src/
  extension.ts
  config/
    settings.ts
    env.ts
  services/
    begetAi.ts
  commands/
    index.ts
    askCode.ts
    fixCode.ts
    system.ts
  ui/
    output.ts
    chat/
      chatView.ts
      chatHtmlBuilder.ts
```

## Разработка

```bash
npm run watch
npm run format
npm run format:check
npm run compile
npm run package
```
