import type { ChatHistoryItem, ChatAttachment } from "./groqTypes";

export type GroundingSource = {
  id: string;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  providers: string[];
  publishedDate?: string;
};

type ProviderResult = {
  name: string;
  configured: boolean;
  ok: boolean;
  sources: Omit<GroundingSource, "id">[];
  note?: string;
  providerAnswer?: string;
};

const GROQ_CHAT_MODEL = process.env.GROQ_CHAT_MODEL || "qwen/qwen3.8-27b";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

function indiaClockContext(): string {
  const now = new Date();
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const weekday = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", weekday: "long",
  }).format(now);
  const time = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit",
    second: "2-digit", hour12: false,
  }).format(now);
  return `SERVER CLOCK (Asia/Kolkata): ${date}, ${weekday}, ${time} IST. For current date/time questions, this clock is authoritative.`;
}

export class GroqChatError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = "GroqChatError";
    this.status = status;
  }
}

function getGroqApiKey(): string {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new GroqChatError("GROQ_API_KEY is missing. Add it to .env or Vercel Environment Variables.", 503);
  return key;
}

function hostname(rawUrl: string): string {
  try { return new URL(rawUrl).hostname.replace(/^www\./, "").toLowerCase(); }
  catch { return ""; }
}

function cleanString(value: unknown, max = 1800): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function makeSource(item: any, provider: string): Omit<GroundingSource, "id"> | null {
  if (!item || typeof item !== "object") return null;
  const url = typeof item.url === "string" ? item.url :
    typeof item.link === "string" ? item.link :
    typeof item.uri === "string" ? item.uri : "";
  if (!/^https?:\/\//i.test(url)) return null;
  const domain = hostname(url);
  if (!domain) return null;
  const title = cleanString(item.title || item.name || item.document?.derivedStructData?.title, 240) || domain;
  const snippet = cleanString(
    item.content || item.snippet || item.description || item.text ||
    item.raw_content || item.highlight || item.highlights?.join?.(" ") ||
    item.extractiveAnswers?.[0]?.content ||
    item.document?.derivedStructData?.snippets?.[0]?.snippet ||
    item.document?.derivedStructData?.description,
    1800,
  );
  const publishedDate = cleanString(item.publishedDate || item.published_date || item.date || item.page_age, 80);
  return { title, url, domain, snippet, providers: [provider], ...(publishedDate ? { publishedDate } : {}) };
}

function parseRecursiveSources(value: any, provider: string): Omit<GroundingSource, "id">[] {
  const found = new Map<string, Omit<GroundingSource, "id">>();
  const visit = (node: any, depth = 0) => {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return; }
    if (typeof node !== "object") return;
    const source = makeSource(node, provider);
    if (source) {
      const previous = found.get(source.url);
      if (!previous) found.set(source.url, source);
      else {
        previous.providers = Array.from(new Set([...previous.providers, provider]));
        if (!previous.snippet && source.snippet) previous.snippet = source.snippet;
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (["input", "instructions", "message", "messages"].includes(key)) continue;
      visit(child, depth + 1);
    }
  };
  visit(value);
  return Array.from(found.values());
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = cleanString(data?.error?.message || data?.message || data?.error || `HTTP ${response.status}`, 300);
      throw new Error(message);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function headersJson(extra: Record<string, string> = {}) {
  return { "Content-Type": "application/json", ...extra };
}

async function braveSearch(query: string): Promise<ProviderResult> {
  const key = process.env.BRAVE_SEARCH_API_KEY;
  if (!key) return { name: "Brave Search", configured: false, ok: false, sources: [], note: "API key not configured" };
  try {
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", "8");
    url.searchParams.set("safesearch", "moderate");
    const data = await fetchJson(url.toString(), { headers: { Accept: "application/json", "X-Subscription-Token": key } });
    const sources = (data?.web?.results || []).map((item: any) => makeSource(item, "Brave Search")).filter(Boolean);
    return { name: "Brave Search", configured: true, ok: sources.length > 0, sources, note: sources.length ? undefined : "No usable URLs returned" };
  } catch (error) {
    return { name: "Brave Search", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

async function tavilySearch(query: string): Promise<ProviderResult> {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return { name: "Tavily", configured: false, ok: false, sources: [], note: "API key not configured" };
  try {
    const data = await fetchJson("https://api.tavily.com/search", {
      method: "POST", headers: headersJson({ Authorization: `Bearer ${key}` }),
      body: JSON.stringify({ query, topic: "general", search_depth: "advanced", max_results: 8, include_answer: false, include_raw_content: false }),
    });
    const sources = (data?.results || []).map((item: any) => makeSource(item, "Tavily")).filter(Boolean);
    return { name: "Tavily", configured: true, ok: sources.length > 0, sources, note: sources.length ? undefined : "No usable URLs returned" };
  } catch (error) {
    return { name: "Tavily", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

async function exaSearch(query: string): Promise<ProviderResult> {
  const key = process.env.EXA_API_KEY;
  if (!key) return { name: "Exa", configured: false, ok: false, sources: [], note: "API key not configured" };
  try {
    const data = await fetchJson("https://api.exa.ai/search", {
      method: "POST", headers: headersJson({ "x-api-key": key }),
      body: JSON.stringify({ query, type: "auto", numResults: 8, contents: { text: { maxCharacters: 1800 }, highlights: true } }),
    });
    const sources = (data?.results || []).map((item: any) => makeSource({
      ...item,
      content: [item.text, ...(item.highlights || [])].filter(Boolean).join(" "),
    }, "Exa")).filter(Boolean);
    return { name: "Exa", configured: true, ok: sources.length > 0, sources, note: sources.length ? undefined : "No usable URLs returned" };
  } catch (error) {
    return { name: "Exa", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

async function googleVertexSearch(query: string): Promise<ProviderResult> {
  const key = process.env.GOOGLE_VERTEX_SEARCH_API_KEY;
  const project = process.env.GOOGLE_VERTEX_PROJECT_ID;
  const engine = process.env.GOOGLE_VERTEX_ENGINE_ID;
  const location = process.env.GOOGLE_VERTEX_LOCATION || "global";
  if (!key || !project || !engine) {
    return { name: "Google Vertex AI Search", configured: false, ok: false, sources: [], note: "API key, project ID or engine ID not configured" };
  }
  try {
    const apiHost = location === "global" ? "discoveryengine.googleapis.com" : `${location}-discoveryengine.googleapis.com`;
    const endpoint = `https://${apiHost}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/collections/default_collection/engines/${encodeURIComponent(engine)}/servingConfigs/default_search:searchLite`;
    const data = await fetchJson(`${endpoint}?key=${encodeURIComponent(key)}`, {
      method: "POST", headers: headersJson(),
      body: JSON.stringify({ query, pageSize: 8 }),
    });
    const sources = (data?.results || []).map((item: any) => {
      const doc = item?.document || {};
      const struct = doc?.derivedStructData || {};
      const snippets = struct?.snippets || [];
      return makeSource({
        url: struct?.link || doc?.uri || "",
        title: struct?.title || doc?.id || "",
        content: snippets.map((s: any) => s.snippet || "").join(" "),
      }, "Google Vertex AI Search");
    }).filter(Boolean);
    return { name: "Google Vertex AI Search", configured: true, ok: sources.length > 0, sources, note: sources.length ? undefined : "No usable URLs returned" };
  } catch (error) {
    return { name: "Google Vertex AI Search", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

async function perplexitySearch(query: string): Promise<ProviderResult> {
  const key = process.env.PERPLEXITY_API_KEY;
  if (!key) return { name: "Perplexity", configured: false, ok: false, sources: [], note: "API key not configured" };
  try {
    // Current Agent API replaces the legacy Sonar chat-completions integration.
    const data = await fetchJson("https://api.perplexity.ai/v1/agent", {
      method: "POST", headers: headersJson({ Authorization: `Bearer ${key}` }),
      body: JSON.stringify({
        effort: "fast",
        instructions: "Search the web for reliable sources relevant to the user's query. Return concise factual findings with source URLs. Do not guess.",
        input: query,
        tools: [{ type: "web_search" }],
        tool_choice: { type: "web_search" },
      }),
    });
    if (data?.status === "failed" || data?.status === "cancelled") {
      throw new Error(cleanString(data?.error?.message || `Agent API status: ${data.status}`, 300));
    }
    const sources = parseRecursiveSources(data, "Perplexity");
    const providerAnswer = cleanString(data?.output_text || data?.output?.map?.((x: any) => x?.content?.map?.((c: any) => c?.text || "").join(" ")).join(" "), 5000);
    return { name: "Perplexity", configured: true, ok: sources.length > 0, sources, providerAnswer, note: sources.length ? undefined : "No usable citations returned" };
  } catch (error) {
    return { name: "Perplexity", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

async function xaiGrokSearch(query: string): Promise<ProviderResult> {
  const key = process.env.XAI_API_KEY;
  if (!key) return { name: "xAI Grok Web Search", configured: false, ok: false, sources: [], note: "API key not configured" };
  try {
    const model = process.env.XAI_SEARCH_MODEL || "grok-4.7";
    const data = await fetchJson("https://api.x.ai/v1/responses", {
      method: "POST", headers: headersJson({ Authorization: `Bearer ${key}` }),
      body: JSON.stringify({
        model,
        input: `Search the web for this query. Return concise factual findings with citations and URLs. Query: ${query}`,
        tools: [{ type: "web_search" }],
        tool_choice: "required",
      }),
    });
    const sources = parseRecursiveSources(data, "xAI Grok");
    const providerAnswer = cleanString(data?.output_text || data?.output?.map?.((x: any) => x?.content?.map?.((c: any) => c?.text || "").join(" ")).join(" "), 5000);
    return { name: "xAI Grok Web Search", configured: true, ok: sources.length > 0, sources, providerAnswer, note: sources.length ? undefined : "No usable citations returned" };
  } catch (error) {
    return { name: "xAI Grok Web Search", configured: true, ok: false, sources: [], note: error instanceof Error ? error.message : "Search failed" };
  }
}

function buildGroundingQuery(prompt: string, history: ChatHistoryItem[] = []): string {
  const followUp = /^(and\\b|also\\b|what about\\b|how about\\b|why\\b|when\\b|where\\b|who\\b|which\\b|tell me more\\b|explain more\\b|what happened next\\b|इसके बारे में|और\\b|उसके बारे में|उसमें|उसका|यह कैसे|ऐसा क्यों)/i.test(prompt.trim());
  if (!followUp) return prompt;
  const previousUser = [...history].reverse().find((item) => item?.role === "user" && item.text?.trim());
  if (!previousUser) return prompt;
  return `Conversation topic: ${previousUser.text.slice(0, 700)}\\nCurrent follow-up question: ${prompt}`;
}

function mergeSources(results: ProviderResult[]): GroundingSource[] {
  const merged = new Map<string, GroundingSource>();
  for (const result of results) {
    for (const source of result.sources) {
      const key = source.url.split("#")[0];
      const current = merged.get(key);
      if (!current) merged.set(key, { ...source, id: `S${merged.size + 1}` });
      else {
        current.providers = Array.from(new Set([...current.providers, ...source.providers]));
        if (source.snippet && source.snippet.length > current.snippet.length) current.snippet = source.snippet;
        if (!current.publishedDate && source.publishedDate) current.publishedDate = source.publishedDate;
      }
    }
  }
  return Array.from(merged.values()).slice(0, 30);
}

function extractJson(text: string): any | null {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(cleaned); } catch { /* continue */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return null;
}

async function groqCompletion(messages: any[], temperature = 0.1, maxTokens = 5000): Promise<string> {
  let response: Response;
  try {
    response = await fetch(GROQ_CHAT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${getGroqApiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: GROQ_CHAT_MODEL, messages, temperature, max_completion_tokens: maxTokens, stream: false }),
    });
  } catch {
    throw new GroqChatError("Could not reach Groq. Check the server connection and try again.", 502);
  }
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    let message = cleanString(data?.error?.message || `Groq request failed (${response.status}).`, 500);
    if (response.status === 401 || response.status === 403) message = "Groq rejected the API key. Check GROQ_API_KEY.";
    if (response.status === 429) message = "Groq rate limit or usage quota reached. Check your Groq account limits.";
    throw new GroqChatError(message, response.status);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new GroqChatError("Groq returned an empty response.", 502);
  return content.trim();
}

const BASE_SYSTEM = `You are Vajra AI. Answer the latest user request directly in the same language as the user's latest message. Use conversation history only to resolve clear follow-ups; do not drag unrelated old topics into a new question. Be honest about uncertainty. Never invent facts, dates, citations, statistics, or URLs. The server clock context is authoritative for current India date/time.`;

export async function createGroqChatReply(input: {
  prompt: string;
  history?: ChatHistoryItem[];
  attachment?: ChatAttachment;
}) {
  const prompt = String(input.prompt || "").trim();
  if (!prompt && !input.attachment) throw new GroqChatError("Please enter a message or attach a file.", 400);

  const useGrounding = prompt.length > 0;
  let sources: GroundingSource[] = [];
  let providerResults: ProviderResult[] = [];
  let audit: any = null;

  if (useGrounding) {
    // All six providers are attempted in parallel for every non-empty text question.
    // Only clearly incomplete follow-ups inherit the nearest previous user topic.
    const groundingQuery = buildGroundingQuery(prompt, input.history || []);
    providerResults = await Promise.all([
      googleVertexSearch(groundingQuery),
      braveSearch(groundingQuery),
      tavilySearch(groundingQuery),
      exaSearch(groundingQuery),
      perplexitySearch(groundingQuery),
      xaiGrokSearch(groundingQuery),
    ]);
    sources = mergeSources(providerResults);
    const minProviders = Math.max(1, Math.min(6, Number(process.env.GROUNDING_MIN_PROVIDERS || 5)));
    const successfulProviders = providerResults.filter((p) => p.ok && p.sources.length > 0);
    if (successfulProviders.length < minProviders || sources.length < 2) {
      const configured = providerResults.filter((p) => p.configured).length;
      const failedNames = providerResults.filter((p) => p.configured && !p.ok).map((p) => `${p.name}: ${p.note || "no results"}`);
      const details = configured === 0
        ? "No search-provider API keys are configured."
        : `Only ${successfulProviders.length} search provider(s) returned usable sources; at least ${minProviders} are required.`;
      throw new GroqChatError(`Mandatory grounding could not complete. ${details} Configure at least ${minProviders} providers. ${failedNames.join("; ")}`.slice(0, 1400), 503);
    }

    const evidence = sources.map((s) => ({
      id: s.id, title: s.title, url: s.url, domain: s.domain,
      providers: s.providers, publishedDate: s.publishedDate || null,
      excerpt: s.snippet,
    }));

    const auditPrompt = `You are an independent evidence auditor. Evaluate the user's question using ONLY the supplied retrieved evidence. Do not use outside memory. Compare claims across different URLs and providers. Distinguish independent sources from duplicates/syndication. Prefer primary official sources for official facts and recent dated sources for current facts. Identify agreements, contradictions, unsupported claims, stale evidence, and missing information. Do not assume a claim is true because many low-quality pages repeat it. Return ONLY valid JSON with this schema:
{"overall":"supported|partially_supported|conflicted|insufficient","confidence":0.0,"supported_claims":[{"claim":"...","source_ids":["S1","S2"],"reason":"..."}],"conflicts":[{"claim":"...","positions":[{"position":"...","source_ids":["S1"]},{"position":"...","source_ids":["S2"]}],"resolution":"... or unresolved"}],"unsupported_or_uncertain":["..."],"best_sources":["S1","S2"]}
Question: ${prompt}
Retrieved evidence: ${JSON.stringify(evidence)}
Provider-generated search summaries (treat only as leads, not independent sources): ${JSON.stringify(providerResults.filter((p) => p.providerAnswer).map((p) => ({ provider: p.name, answer: p.providerAnswer })))}`;
    const auditText = await groqCompletion([
      { role: "system", content: "Return valid JSON only. Be conservative and evidence-led." },
      { role: "user", content: auditPrompt },
    ], 0, 3000);
    audit = extractJson(auditText) || {
      overall: "insufficient",
      confidence: 0,
      supported_claims: [],
      conflicts: [],
      unsupported_or_uncertain: ["The evidence audit could not be parsed reliably."],
      raw_audit: auditText.slice(0, 3000),
    };
  }

  const history = (input.history || [])
    .filter((item) => item && (item.role === "user" || item.role === "assistant") && typeof item.text === "string" && item.text.trim())
    .slice(-12)
    .map((item) => ({ role: item.role, content: item.text.slice(0, 6000) }));

  let userContent: any = prompt || "Please analyze the attached content.";
  if (input.attachment?.text) userContent += `\n\n[Attached text file]\n${input.attachment.text.slice(0, 100000)}`;
  if (input.attachment?.data && input.attachment?.mimeType?.startsWith("image/")) {
    userContent = [
      { type: "text", text: userContent },
      { type: "image_url", image_url: { url: `data:${input.attachment.mimeType};base64,${input.attachment.data}` } },
    ];
  } else if (input.attachment?.data) {
    throw new GroqChatError("This attachment type is not supported by Groq Chat.", 415);
  }

  const providerSummary = providerResults.map((p) => ({
    provider: p.name, status: p.ok ? "success" : p.configured ? "failed" : "not_configured",
    source_count: p.sources.length, note: p.note || undefined,
  }));

  const researchContext = useGrounding
    ? `\n\nMANDATORY RETRIEVED EVIDENCE (use this as the factual basis; do not invent beyond it):\n${JSON.stringify(sources.map((s) => ({ id: s.id, title: s.title, url: s.url, domain: s.domain, providers: s.providers, publishedDate: s.publishedDate || null, excerpt: s.snippet })))}\n\nINDEPENDENT FACT-CHECK / CONTRADICTION AUDIT:\n${JSON.stringify(audit)}\n\nAnswer rules: Cite factual claims inline using only [S1], [S2] etc. Prefer claims marked supported. If the audit is conflicted, explain the competing evidence and do not conceal the disagreement. If evidence is insufficient, say so. Do not treat a provider's AI summary as a primary source. Use the same language as the latest user question.`
    : "";

  const answer = await groqCompletion([
    { role: "system", content: `${BASE_SYSTEM}\n\n${indiaClockContext()}${researchContext}` },
    ...history,
    { role: "user", content: userContent },
  ], useGrounding ? 0.2 : 0.6, useGrounding ? 5500 : 4096);

  return {
    answer,
    sources: sources.map(({ id, title, url, domain, providers, publishedDate }) => ({ id, title, url, domain, providers, publishedDate })),
    grounded: useGrounding && sources.length > 0,
    verification: useGrounding ? {
      overall: audit?.overall || "insufficient",
      confidence: typeof audit?.confidence === "number" ? audit.confidence : 0,
      conflictCount: Array.isArray(audit?.conflicts) ? audit.conflicts.length : 0,
      supportedClaimCount: Array.isArray(audit?.supported_claims) ? audit.supported_claims.length : 0,
    } : null,
    providers: providerSummary,
  };
}
