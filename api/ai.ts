// Vercel serverless route: proxies the two AI tasks to the Gemini API so the key never reaches the browser.
// Env: GEMINI_API_KEY (required), GEMINI_MODEL (optional, tried first before the fallbacks below).

const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;

// Free-tier friendly models, tried in order when one is missing, rate-limited or overloaded.
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash'];

const MAX_TERM = 120;
const MAX_TEXT = 600;

type AIRequest =
  | { task: 'analyze'; term: string }
  | { task: 'evaluate'; term: string; vi: string; sentence: string };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function parseRequest(body: unknown): AIRequest | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const term = str(b.term, MAX_TERM);
  if (!term) return null;
  if (b.task === 'analyze') return { task: 'analyze', term };
  if (b.task === 'evaluate') {
    const sentence = str(b.sentence, MAX_TEXT);
    const vi = typeof b.vi === 'string' ? b.vi.trim().slice(0, MAX_TEXT) : '';
    return sentence ? { task: 'evaluate', term, vi, sentence } : null;
  }
  return null;
}

function analyzePrompt(trimmed: string): string {
  return `Bạn là chuyên gia thẩm định từ điển tiếng Anh cho người Việt học tiếng Anh theo chuẩn Cambridge Learner's Dictionary.
Hãy thẩm định và phân tích từ/cụm từ/cấu trúc sau: "${trimmed}".

YÊU CẦU ĐẶC BIỆT VỀ KIỂM TRA LỖI VÀ CHÍNH TẢ (Linguistic Validation Gate):
1. Kiểm tra xem "${trimmed}" có phải từ vựng/cụm từ/cấu trúc tiếng Anh hợp lệ hay không. Nếu chỉ là chuỗi ký tự gõ bừa, vô nghĩa, spam (ví dụ: "asdfgh", "xxyyzz", số linh tinh), hãy đặt "isValid": false và ghi rõ lý do vào "warningMessage".
2. Nếu người dùng gõ sai chính tả (ví dụ "computr", "recieve"), hãy đặt "isValid": true, "isCorrected": true, "correctedFrom": "${trimmed}", "term": "từ đã sửa chuẩn xác", và "warningMessage": "Đã tự động sửa chính tả từ '${trimmed}' thành '...'".
3. Phân biệt rõ ràng giữa 3 phần:
   - "synonyms": Các từ/cụm từ đồng nghĩa (ngăn cách bằng dấu phẩy)
   - "antonyms": Các từ/cụm từ trái nghĩa (ngăn cách bằng dấu phẩy)
   - "fam": Họ từ (Word Family) liệt kê các dạng từ loại khác (danh/động/tính/trạng từ), ví dụ: "act (v), active (adj), action (n)"
4. "topic": Chọn một chủ đề phù hợp nhất trong số: Chung | Giao tiếp hằng ngày | Công sở & Kinh doanh | IELTS & Học thuật | Công nghệ & IT | Du lịch & Đời sống | Cảm xúc & Tính cách

Yêu cầu trả về DUY NHẤT một chuỗi JSON thuần túy (không bọc trong \`\`\`json markdown), với cấu trúc sau:
{
  "isValid": true,
  "isCorrected": false,
  "correctedFrom": "${trimmed}",
  "warningMessage": "để trống nếu từ chuẩn, hoặc ghi chú nếu có cảnh báo chính tả/ngữ pháp",
  "term": "từ đã sửa lỗi chính tả nếu có, giữ nguyên sb/sth với cấu trúc",
  "cat": "chọn chính xác một trong 6 loại: Từ đơn | Cụm động từ | Cấu trúc | Thành ngữ | Collocation | Cụm từ khác",
  "pos": "từ loại (v, n, adj, adv, phrasal verb, idiom, pattern...)",
  "vi": "nghĩa tiếng Việt ngắn gọn, dễ hiểu",
  "ipa": "phiên âm IPA chuẩn Anh-Mỹ, ví dụ: /ˈæk.tɪv/",
  "en": "định nghĩa tiếng Anh đơn giản theo phong cách từ điển Cambridge",
  "ex": "một câu ví dụ ngắn, đơn giản dưới 10 từ có dùng từ này",
  "cloze": "câu ví dụ trên nhưng thay đúng từ đó bằng ____",
  "ans": "chính xác phần từ được thay bằng ____",
  "synonyms": "từ đồng nghĩa (vd: fast, rapid, speedy)",
  "antonyms": "từ trái nghĩa (vd: slow, sluggish)",
  "fam": "họ từ nếu có, ví dụ: act (v), active (adj), activity (n)",
  "topic": "chọn 1 trong các chủ đề trên"
}`;
}

function evaluatePrompt(term: string, vi: string, userSentence: string): string {
  return `Bạn là giáo viên tiếng Anh bản ngữ hỗ trợ học viên Việt Nam.
Từ vựng cần luyện tập: "${term}" (Nghĩa: "${vi}").
Câu học viên vừa viết: "${userSentence}".

Hãy chấm điểm xem câu trên có dùng đúng từ và đúng ngữ pháp không.
Trả về DUY NHẤT một chuỗi JSON thuần túy (không bọc trong \`\`\`json markdown):
{
  "isCorrect": true/false (true nếu dùng từ đúng ngữ cảnh và đúng ngữ pháp cơ bản),
  "feedbackVi": "Nhận xét chi tiết bằng tiếng Việt về cách dùng từ, cấu trúc ngữ pháp",
  "suggestedSentence": "Câu gợi ý viết lại cho tự nhiên và chuẩn xác nhất"
}`;
}

export async function POST(request: Request): Promise<Response> {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return json(503, { error: 'Máy chủ chưa cấu hình GEMINI_API_KEY.' });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'Yêu cầu không hợp lệ.' });
  }
  const req = parseRequest(body);
  if (!req) return json(400, { error: 'Thiếu hoặc sai dữ liệu đầu vào.' });

  const prompt = req.task === 'analyze' ? analyzePrompt(req.term) : evaluatePrompt(req.term, req.vi, req.sentence);
  const models = [...new Set([env.GEMINI_MODEL, ...FALLBACK_MODELS].filter((m): m is string => Boolean(m)))];
  let lastError = 'không có chi tiết';

  for (const model of models) {
    try {
      const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: req.task === 'analyze' ? 0.2 : 0.3 },
        }),
      });

      if (!upstream.ok) {
        const raw = await upstream.text();
        console.error('Gemini API error', model, upstream.status, raw);
        let detail = '';
        try {
          detail = ((JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? '').slice(0, 300);
        } catch {
          // non-JSON error body
        }
        lastError = `${model} (${upstream.status}): ${detail || 'không có chi tiết'}`;
        // Model missing / quota / overloaded: try the next model. Anything else (bad key, bad request) will not improve.
        if ([404, 429, 500, 502, 503, 504].includes(upstream.status)) continue;
        break;
      }

      const data = (await upstream.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
      if (text) return json(200, { text });
      lastError = `${model}: không trả về nội dung`;
    } catch (err: unknown) {
      console.error('Gemini API request failed', model, err);
      lastError = `${model}: không thể kết nối`;
    }
  }

  return json(502, { error: `Gemini API lỗi: ${lastError}` });
}
