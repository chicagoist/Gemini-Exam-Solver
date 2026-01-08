// background.js
// ==========================================
// GEMINI SOLVER 2.5.1 — Background (No-Cache Fix)
// ==========================================

chrome.action.onClicked.addListener((tab) => {
    chrome.tabs.sendMessage(tab.id, { action: "TOGGLE_PANEL" });
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "CAPTURE_AND_SOLVE") {
        processVisualRequest(sender.tab, sendResponse);
        return true; // Важно для асинхронности
    }
    if (request.action === "AUDIO_SOLVE") {
        processAudioRequest(request.audioData, sendResponse);
        return true;
    }
});

// --- Логика обработки скриншота ---
async function processVisualRequest(tab, sendResponse) {
    try {
        // 1. Извлекаем текст (ТЕПЕРЬ БЕЗ МУСОРА ОТ ПЛАГИНА)
        const injectionResults = await chrome.scripting.executeScript({
            target: { tabId: tab.id, allFrames: true },
            func: getDeepText
        });

        let fullPageText = "";
        if (injectionResults) {
            fullPageText = injectionResults
                .map(frame => frame.result && frame.result.trim().length > 5 ? `=== FRAME ===\n${frame.result}` : null)
                .filter(t => t !== null)
                .join("\n\n");
        }
        
        // Лимит 300к символов
        if (fullPageText.length > 300000) fullPageText = fullPageText.substring(0, 300000);

        // 2. Скриншот
        const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "png" });

        // 3. Ключ
        const storage = await chrome.storage.local.get(['geminiKey']);
        if (!storage.geminiKey) {
            sendResponse({ error: "Введите API Key!" });
            return;
        }

        // 4. Запрос
        const result = await askGemini(storage.geminiKey, {
            type: 'image',
            image: dataUrl,
            text: fullPageText
        });

        sendResponse({ answer: result.text, model: result.model });

    } catch (err) {
        console.error("Visual Request Error:", err);
        sendResponse({ error: err.message });
    }
}

// --- Логика обработки аудио ---
async function processAudioRequest(base64Audio, sendResponse) {
    try {
        const storage = await chrome.storage.local.get(['geminiKey']);
        if (!storage.geminiKey) {
            sendResponse({ error: "Введите API Key!" });
            return;
        }

        const result = await askGemini(storage.geminiKey, {
            type: 'audio',
            audio: base64Audio
        });

        sendResponse({ answer: result.text, model: result.model });
    } catch (err) {
        sendResponse({ error: err.message });
    }
}

// --- Запрос к Gemini (Formatter Fix) ---
async function askGemini(apiKey, inputData) {
    const MODELS = [
        { name: "gemini-3-flash-preview", timeout: 30000 },
        { name: "gemini-2.5-flash", timeout: 25000 }
    ];

    const safetySettings = [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
    ];

    let contents = [];
    let systemInstructionText = "";

    // === ОБНОВЛЕННЫЙ ПРОМПТ ===
    const baseInstruction = `
1. Роль: Ты эксперт по техническим экзаменам (Cisco, Linux, DevOps, Networking).
2. Твоя задача: Найти вопрос на скриншоте или в тексте и дать правильный ответ.

АЛГОРИТМ:
1. Проанализируй скриншот (это приоритет для понимания вопроса).
2. Проанализируй текст страницы (помогает, если скриншот обрезан).
3. Игнорируй элементы интерфейса.

СТРОГИЕ ПРАВИЛА ФОРМАТА:
1. Если ответ один: просто напиши его текст.
2. Если ответов несколько (Choose two/three): оформи их нумерованным списком (1. ..., 2. ...), каждый с новой строки.
3. Язык ответа: никогда не передодить технические термины, команды и технические аббревиатуры.

ШАБЛОН ОТВЕТА (Пример):
Правильный ответ:
1. Первое утверждение
2. Второе утверждение

Пояснение:
Краткое объяснение, почему это верно только на РУССКОМ ЯЗЫКЕ.
`;

    if (inputData.type === 'image') {
        const cleanImage = inputData.image.split(',')[1];
        systemInstructionText = baseInstruction + `
ЗАДАЧА:
- Проанализируй скриншот и текст.
- Найди вопрос.
- Если это Matching (сопоставление) - напиши список пар (А -> Б).
`;
        contents = [{
            parts: [
                { text: `ТЕКСТ СТРАНИЦЫ:\n${inputData.text || "Нет текста"}` },
                { inline_data: { mime_type: "image/png", data: cleanImage } }
            ]
        }];

    } else if (inputData.type === 'audio') {
        const cleanAudio = inputData.audio.split(',')[1];
        systemInstructionText = baseInstruction + `
ЗАДАЧА:
1. Послушай вопрос.
2. Дай краткий ответ на русском.
3. Язык ответа: никогда не передодить технические термины, команды и технические аббревиатуры.
`;
        contents = [{
            parts: [
                { inline_data: { mime_type: "audio/webm", data: cleanAudio } }
            ]
        }];
    }

    let lastError = "";

    for (const m of MODELS) {
        // === FIX 1: ДОБАВЛЯЕМ TIMESTAMP, ЧТОБЫ URL БЫЛ УНИКАЛЬНЫМ ===
        const timestamp = Date.now(); 
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${m.name}:generateContent?key=${apiKey}&t=${timestamp}`;

        try {
            const controller = new AbortController();
            const id = setTimeout(() => controller.abort(), m.timeout);

            const response = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ 
                    contents: contents,
                    system_instruction: { parts: [{ text: systemInstructionText }] },
                    safetySettings: safetySettings 
                }),
                signal: controller.signal,
                // === FIX 2: ЯВНО ОТКЛЮЧАЕМ КЭШ БРАУЗЕРА ===
                cache: "no-store" 
            });
            clearTimeout(id);

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                const errorMessage = errData.error?.message || response.statusText;
                console.warn(`Model ${m.name} skipped: ${response.status} - ${errorMessage}`);
                lastError = `${response.status}: ${errorMessage}`;
                continue; 
            }

            const data = await response.json();
            
            if (data.promptFeedback && data.promptFeedback.blockReason) {
                lastError = `Safety Filter: ${data.promptFeedback.blockReason}`;
                continue;
            }

            if (data.candidates && data.candidates[0].content) {
                let rawText = data.candidates[0].content.parts[0].text;
                
                // JSON CLEANUP
                try {
                    if (rawText.includes("```json")) {
                        rawText = rawText.replace(/```json/g, "").replace(/```/g, "");
                    }
                    
                    const firstChar = rawText.trim()[0];
                    if (firstChar === '{') {
                        const json = JSON.parse(rawText);
                        let prettyText = "";
                        const ans = json.answer || json.answers;
                        
                        if (ans) {
                            if (Array.isArray(ans)) {
                                prettyText += "Правильный ответ:\n" + ans.map((line, index) => `${index + 1}. ${line}`).join("\n");
                            } else {
                                prettyText += `Правильный ответ:\n${ans}`;
                            }
                            prettyText += "\n\n";
                        }
                        if (json.explanation) prettyText += `Пояснение:\n${json.explanation}`;
                        if (prettyText) rawText = prettyText;
                    }
                } catch (e) {}

                return {
                    text: rawText,
                    model: m.name
                };
            } else {
                lastError = "Empty response.";
            }

        } catch (e) {
            lastError = e.message;
        }
    }

    throw new Error(`Все модели недоступны. Ошибка: ${lastError}`);
}

// === FIX 3: ИГНОРИРУЕМ ТЕКСТ САМОГО ПЛАГИНА ===
function getDeepText() {
    function traverse(n) {
        // Пропускаем скрипты, стили И НАШ ПАНЕЛЬ (gemini-floating-panel)
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME'].includes(n.tagName)) return "";
        if (n.id === "gemini-floating-panel") return ""; // <--- ВАЖНОЕ ИЗМЕНЕНИЕ
        
        if (n.nodeType === 3) return n.textContent.trim() + " ";
        if (n.shadowRoot) return traverse(n.shadowRoot);
        let t = "";
        if (n.childNodes) n.childNodes.forEach(c => t += traverse(c));
        return t;
    }
    return traverse(document.body);
}