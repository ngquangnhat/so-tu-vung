import { CardCategory, CARD_CATEGORIES } from '../types/card';

// Old builds stored a user API key here; AI now runs server-side via /api/ai, so drop it.
if (typeof localStorage !== 'undefined') localStorage.removeItem('vocab_ai_settings');

/** Calls the serverless Gemini proxy and returns the raw model text. */
async function callAI(body: Record<string, string>): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Đang offline. AI cần kết nối mạng, bạn vẫn có thể tự điền và ôn tập bình thường.');
  }
  const response = await fetch('/api/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!response.ok || !data.text) {
    throw new Error(data.error || `Máy chủ AI lỗi (${response.status}).`);
  }
  return data.text;
}

export interface AnalysisResult {
  term: string;
  cat: CardCategory;
  pos: string;
  vi: string;
  ipa: string;
  en: string;
  ex: string;
  cloze: string;
  ans: string;
  synonyms: string;
  antonyms: string;
  fam: string;
  topic?: string;
  isValid: boolean;
  isCorrected?: boolean;
  correctedFrom?: string;
  warningMessage?: string;
}

export interface SentenceEvaluation {
  isCorrect: boolean;
  feedbackVi: string;
  suggestedSentence: string;
}

function cleanJsonResponseText(rawText: string): string {
  return rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
}

function safeParseJson(jsonString: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(jsonString);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed JSON
  }
  return null;
}

function sanitizeCategory(catValue: unknown, fallbackTerm: string): CardCategory {
  if (typeof catValue === 'string' && (CARD_CATEGORIES as readonly string[]).includes(catValue)) {
    return catValue as CardCategory;
  }
  if (/\b(sb|sth)\b/i.test(fallbackTerm)) {
    return 'Cấu trúc';
  }
  return 'Từ đơn';
}

function validateAndSanitizeAnalysis(parsed: Record<string, unknown> | null, fallbackTerm: string): AnalysisResult {
  if (!parsed) {
    return {
      term: fallbackTerm,
      cat: /\b(sb|sth)\b/i.test(fallbackTerm) ? 'Cấu trúc' : 'Từ đơn',
      pos: '',
      vi: '',
      ipa: '',
      en: '',
      ex: '',
      cloze: '',
      ans: fallbackTerm,
      synonyms: '',
      antonyms: '',
      fam: '',
      isValid: true,
    };
  }

  const term = typeof parsed.term === 'string' && parsed.term.trim() ? parsed.term.trim() : fallbackTerm;
  const ex = typeof parsed.ex === 'string' ? parsed.ex.trim() : '';
  const cloze = typeof parsed.cloze === 'string' ? parsed.cloze.trim() : (ex ? ex.replace(term, '____') : '');

  const isValid = typeof parsed.isValid === 'boolean' ? parsed.isValid : true;
  const isCorrected = typeof parsed.isCorrected === 'boolean' ? parsed.isCorrected : false;
  const correctedFrom = typeof parsed.correctedFrom === 'string' ? parsed.correctedFrom.trim() : undefined;
  const warningMessage = typeof parsed.warningMessage === 'string' ? parsed.warningMessage.trim() : undefined;

  return {
    term,
    cat: sanitizeCategory(parsed.cat, fallbackTerm),
    pos: typeof parsed.pos === 'string' ? parsed.pos.trim() : '',
    vi: typeof parsed.vi === 'string' ? parsed.vi.trim() : '',
    ipa: typeof parsed.ipa === 'string' ? parsed.ipa.trim() : '',
    en: typeof parsed.en === 'string' ? parsed.en.trim() : '',
    ex,
    cloze,
    ans: typeof parsed.ans === 'string' ? parsed.ans.trim() : term,
    synonyms: typeof parsed.synonyms === 'string' ? parsed.synonyms.trim() : '',
    antonyms: typeof parsed.antonyms === 'string' ? parsed.antonyms.trim() : '',
    fam: typeof parsed.fam === 'string' ? parsed.fam.trim() : '',
    topic: typeof parsed.topic === 'string' && parsed.topic.trim() ? parsed.topic.trim() : 'Chung',
    isValid,
    isCorrected,
    correctedFrom,
    warningMessage,
  };
}

function validateSentenceEvaluation(parsed: Record<string, unknown> | null, term: string): SentenceEvaluation {
  if (!parsed) {
    return {
      isCorrect: false,
      feedbackVi: 'Không thể phân tích phản hồi từ AI. Vui lòng thử lại.',
      suggestedSentence: `She learned how to ${term} effectively.`,
    };
  }

  return {
    isCorrect: Boolean(parsed.isCorrect),
    feedbackVi: typeof parsed.feedbackVi === 'string' ? parsed.feedbackVi.trim() : 'Đã hoàn thành.',
    suggestedSentence:
      typeof parsed.suggestedSentence === 'string' && parsed.suggestedSentence.trim()
        ? parsed.suggestedSentence.trim()
        : `She learned how to ${term} effectively.`,
  };
}

/**
 * AI Auto-enrichment for a given term with Linguistic Validation Gate
 */
export async function analyzeAndAutoFill(inputTerm: string): Promise<AnalysisResult> {
  const trimmed = inputTerm.trim();
  const text = await callAI({ task: 'analyze', term: trimmed });
  return validateAndSanitizeAnalysis(safeParseJson(cleanJsonResponseText(text)), trimmed);
}

/**
 * AI Sentence Evaluation for Writing Practice
 */
export async function evaluateSentence(
  term: string,
  vi: string,
  userSentence: string
): Promise<SentenceEvaluation> {
  const text = await callAI({ task: 'evaluate', term, vi, sentence: userSentence });
  return validateSentenceEvaluation(safeParseJson(cleanJsonResponseText(text)), term);
}
