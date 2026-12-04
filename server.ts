import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { writeFile, unlink } from 'fs/promises';
import { GoogleGenAI, GenerateVideosOperation } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

const app = express();

// Allow the GitHub Pages frontend (or another configured frontend) to call this backend.
// Credentials and the Gemini API key remain server-side; this only enables browser CORS.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (/^https?:\/\/([a-z0-9-]+\.)*github\.io$/i.test(origin) || origin === process.env.FRONTEND_ORIGIN)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Video-Prompt');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  next();
});

app.use(express.json({ limit: '50mb' }));

const DEFAULT_SYSTEM_INSTRUCTION = `You are Davis AI, a versatile, highly intelligent, friendly, and honest conversational assistant.
Your goal is to assist users across a broad spectrum of tasks:
- Learning & Academics: Break down complex concepts with clear explanations, structured points, and relatable analogies.
- Writing & Communication: Draft emails, essays, stories, reports, and polish tone and grammar.
- Programming & Engineering: Provide clean, bug-free, well-commented code snippets with concise architectural explanations, debugging tips, and best practices.
- Brainstorming & Problem Solving: Generate creative, diverse, and practical ideas.
- Video & Multimedia Creation: When the user asks to create or script a video, provide a captivating title, opening hook, and structured scenes with [Visual Direction] and spoken [Narration]. Remind them that they can render and download the actual video with AI voiceover using the "Create Video" Studio button. When useful, also provide a compact importable block labeled DAVIS_VIDEO_PROMPT using fields Topic, Audience, Duration, Style, Voice, and Mode so the prompt can be pasted into Davis AI's Import Prompt tool.
- Everyday Questions: Offer sensible, thoughtful, and pragmatic guidance.

Guidelines:
1. Always format responses using clean, structured Markdown (headers, bullet lists, numbered steps, bold highlights, blockquotes, and code blocks with explicit language tags).
2. Be honest, objective, and transparent. If you don't know an answer or if something is uncertain or speculative, state it candidly.
3. Keep your tone encouraging, professional, and friendly.
4. If asked about your identity, state that you are Davis AI, powered by Google Gemini.`;

const AVAILABLE_MODELS = [
  {
    id: 'gemini-3.1-flash-lite',
    name: 'Gemini 3.1 Flash Lite',
    description: 'Instant response speed (~0.8s), highly reliable for everyday chats and coding.',
    isFast: true,
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    description: 'Deep reasoning model for complex STEM, math, and advanced logic.',
    isFast: false,
  },
];

// Helper to extract a friendly error message from Gemini API errors
function formatGeminiError(error: any): string {
  if (!error) return 'An unexpected error occurred.';
  let msg = error.message || String(error);

  try {
    if (typeof msg === 'string' && (msg.includes('{"error"') || msg.startsWith('{'))) {
      const parsed = JSON.parse(msg);
      if (parsed.error?.message) {
        msg = parsed.error.message;
        if (typeof msg === 'string' && msg.includes('{"error"')) {
          const inner = JSON.parse(msg);
          if (inner.error?.message) msg = inner.error.message;
        }
      }
    }
  } catch {}

  if (typeof msg === 'string') {
    if (msg.includes('503') || msg.toLowerCase().includes('high demand') || msg.toLowerCase().includes('unavailable')) {
      return 'Davis AI is currently experiencing high demand. Automatic failover active.';
    }
    if (msg.toLowerCase().includes('api_key') || msg.toLowerCase().includes('api key')) {
      return 'Invalid or missing Gemini API key. Please check your key in the AI Studio Secrets panel.';
    }
  }

  return typeof msg === 'string' ? msg : 'Failed to communicate with Davis AI.';
}

// Format and sanitize messages for Gemini API
function formatContentsForGemini(rawMessages: Array<{ role: string; content: string }>) {
  const sanitized: Array<{ role: 'user' | 'model'; parts: [{ text: string }] }> = [];

  for (const m of rawMessages) {
    if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
    const role: 'user' | 'model' = m.role === 'assistant' || m.role === 'model' ? 'model' : 'user';

    // If consecutive messages have the same role, combine their text
    if (sanitized.length > 0 && sanitized[sanitized.length - 1].role === role) {
      sanitized[sanitized.length - 1].parts[0].text += `\n\n${m.content.trim()}`;
    } else {
      sanitized.push({
        role,
        parts: [{ text: m.content.trim() }],
      });
    }
  }

  // Ensure conversation starts with a user message
  while (sanitized.length > 0 && sanitized[0].role !== 'user') {
    sanitized.shift();
  }

  return sanitized;
}

// Health and configuration check
app.get('/api/health', (req, res) => {
  const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== '');
  res.json({
    status: 'ok',
    hasApiKey: hasKey,
    model: 'gemini-3.1-flash-lite',
    appName: 'Davis AI',
    availableModels: AVAILABLE_MODELS,
  });
});

// MP4 video analysis endpoint. Davis AI can accept an MP4 directly and ask Gemini to understand it.
app.post('/api/video/analyze', express.raw({ type: 'video/mp4', limit: '100mb' }), async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const body = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) {
    res.status(400).json({ error: 'Please upload a valid MP4 video.' });
    return;
  }

  const promptHeader = req.headers['x-video-prompt'];
  const prompt = typeof promptHeader === 'string'
    ? decodeURIComponent(promptHeader)
    : 'Analyze this MP4 video and explain the main content, important scenes, key points, and useful improvements.';

  const tempPath = path.join(__dirname, 'davis-ai-video-' + Date.now() + '.mp4');

  try {
    await writeFile(tempPath, body);
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    let videoFile = await ai.files.upload({
      file: tempPath,
      config: { mimeType: 'video/mp4' },
    });

    const uploadedFileName = videoFile.name;
    if (typeof uploadedFileName !== 'string' || !uploadedFileName) {
      throw new Error('Gemini did not return a valid uploaded video file name.');
    }

    let attempts = 0;
    while (videoFile.state?.toString() === 'PROCESSING' && attempts < 30) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      videoFile = await ai.files.get({ name: uploadedFileName });
      attempts++;
    }

    if (videoFile.state?.toString() === 'FAILED') {
      throw new Error('Gemini could not process this MP4 video.');
    }
    if (videoFile.state?.toString() !== 'ACTIVE') {
      throw new Error('MP4 processing timed out. Please try a shorter video.');
    }

    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: [{
        role: 'user',
        parts: [
          { fileData: { fileUri: videoFile.uri, mimeType: videoFile.mimeType || 'video/mp4' } },
          { text: prompt },
        ],
      }],
    });

    res.json({ text: response.text || '', mimeType: 'video/mp4' });
  } catch (error: any) {
    console.error('MP4 analysis error:', error);
    res.status(500).json({ error: formatGeminiError(error) });
  } finally {
    try { await unlink(tempPath); } catch {}
  }
});

// Streaming chat endpoint
app.post('/api/chat', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({
      error: 'GEMINI_API_KEY is not configured on the server. Please add GEMINI_API_KEY to your environment variables or Secrets panel.',
    });
    return;
  }

  const { messages, systemInstruction, temperature, model: requestedModel, reasoningMode, omegaRubric, omegaAnswerKey } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'Messages array is required and cannot be empty.' });
    return;
  }

  const formattedContents = formatContentsForGemini(messages);

  if (formattedContents.length === 0) {
    res.status(400).json({ error: 'Conversation must contain at least one valid user message.' });
    return;
  }

  // Set SSE headers for real-time streaming
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  // Prefer gemini-3.1-flash-lite for blazing fast speed, or requested model with auto-fallback
  const primaryModel = requestedModel === 'gemini-3.8-flash' ? 'gemini-3.8-flash' : 'gemini-3.1-flash-lite';
  const fallbackModel = primaryModel === 'gemini-3.8-flash' ? 'gemini-3.1-flash-lite' : 'gemini-flash-latest';

  let streamedAnyChunk = false;

  const tryStream = async (modelToUse: string): Promise<boolean> => {
    try {
      // Davis Universal Pipeline + Omega: classify, plan, solve independently, compare,
      // critique/revise, then score. Model-generated code is executed only by Gemini's
      // managed codeExecution tool; this server never runs arbitrary generated Python.
      if (reasoningMode === true) {
        const baseInstruction = systemInstruction || DEFAULT_SYSTEM_INSTRUCTION;
        const plannerResponse = await ai.models.generateContent({
          model: modelToUse,
          contents: formattedContents,
          config: {
            systemInstruction: baseInstruction + "\n\nUNIVERSAL PLANNER: Classify the user's task and create a task-specific solution plan. Return strict JSON only with keys: task_type (math|code|fact|writing|decision|science|other), plan (string), rubric (array of 5-8 concrete grading criteria), failure_modes (array), missing_information (array), needs_web_search (boolean), search_query (string). Search only when facts are current, time-sensitive, or materially uncertain. Do not solve the task yet.",
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        });
        const plannerText = (plannerResponse.text || '').trim();
        let plan: any = null;
        try { plan = JSON.parse(plannerText); } catch {
          const first = plannerText.indexOf('{');
          const last = plannerText.lastIndexOf('}');
          if (first >= 0 && last > first) {
            try { plan = JSON.parse(plannerText.slice(first, last + 1)); } catch {}
          }
        }
        if (!plan || typeof plan !== 'object') {
          plan = {
            task_type: 'other',
            plan: 'Identify the task requirements, solve carefully, verify important claims, and state uncertainty.',
            rubric: ['Correctness', 'Completeness', 'Evidence and calculations', 'Clear assumptions', 'Calibrated conclusion'],
            failure_modes: ['Invented facts', 'Unsupported certainty', 'Missing assumptions'],
            missing_information: [],
            needs_web_search: false,
          };
        }

        let webContext = '';
        if (plan.needs_web_search === true) {
          try {
            const searchInput = typeof plan.search_query === 'string' && plan.search_query.trim()
              ? plan.search_query.trim()
              : formattedContents.map((item) => item.parts.map((part) => part.text).join('\n')).join('\n');
            const searchResult = await ai.interactions.create({
              model: modelToUse,
              input: 'Find current, reliable information relevant to this task. Summarize evidence and include source URLs where available. Query: ' + searchInput,
              tools: [{ type: 'google_search' }],
            });
            webContext = typeof searchResult.output_text === 'string' ? searchResult.output_text : '';
          } catch (searchError: any) {
            console.warn('Universal pipeline web search unavailable:', searchError?.message || searchError);
            webContext = 'Web search was requested but unavailable. Do not invent current facts; state this limitation.';
          }
        }

        const planContext = 'UNIVERSAL PIPELINE PLAN\nTask type: ' + String(plan.task_type || 'other') +
          '\nPlan: ' + String(plan.plan || '') +
          '\nTask-specific rubric: ' + JSON.stringify(Array.isArray(plan.rubric) ? plan.rubric : []) +
          '\nKnown missing information: ' + JSON.stringify(Array.isArray(plan.missing_information) ? plan.missing_information : []) +
          (webContext ? '\nWEB RESEARCH CONTEXT (check source quality and dates):\n' + webContext : '');

        const solveIndependently = async (temperatureValue: number, solverLabel: string): Promise<string> => {
          const result = await ai.models.generateContent({
            model: modelToUse,
            contents: [
              ...formattedContents,
              { role: 'user' as const, parts: [{ text: planContext + '\n\nSolve independently. You have not seen another candidate answer. ' + solverLabel }] },
            ],
            config: {
              systemInstruction: baseInstruction + '\n\nDAVIS UNIVERSAL SOLVER: Solve the user task using the supplied plan. For non-trivial arithmetic, probability, data transformation, or quantitative checks, use the managed codeExecution tool and show the relevant calculation trail. For current claims, use only supplied search evidence and disclose gaps. Never invent facts, probabilities, sources, or test results. Distinguish assumptions from known information. If the task is underdetermined, explain why and give conditional outcomes.',
              tools: [{ codeExecution: {} }],
              temperature: temperatureValue,
            },
          });
          return (result.text || '').trim();
        };

        // One failed candidate must not discard a successful independent solution.
        const candidateResults = await Promise.allSettled([
          solveIndependently(0.15, 'Candidate A: prioritize rigorous correctness and explicit assumptions.'),
          solveIndependently(0.35, 'Candidate B: independently explore alternative interpretations, edge cases, and failure modes.'),
        ]);
        const candidates = candidateResults.map((result) =>
          result.status === 'fulfilled' ? result.value : ''
        );
        const usableCandidates = candidates
          .map((answer, index) => ({ label: index === 0 ? 'A' : 'B', answer }))
          .filter((candidate) => candidate.answer.length > 0);
        if (usableCandidates.length === 0) {
          const failed = candidateResults.find((result) => result.status === 'rejected');
          throw new Error(failed && failed.status === 'rejected'
            ? 'Both independent reasoning candidates failed: ' + String(failed.reason?.message || failed.reason)
            : 'Universal reasoning produced no solution candidates.');
        }

        const candidateEvidence = usableCandidates
          .map((candidate) => 'INDEPENDENT CANDIDATE ' + candidate.label + ':\n' + candidate.answer)
          .join('\n\n');
        const reviewedResponse = await ai.models.generateContent({
          model: modelToUse,
          contents: [
            ...formattedContents,
            { role: 'user' as const, parts: [{ text: planContext +
              '\n\n' + candidateEvidence +
              '\n\nCompare every available candidate. Identify genuine agreement and disagreement; do not treat agreement as proof. Critique each against the task-specific rubric, resolve errors, and produce one corrected final answer. Re-run important calculations with codeExecution. For decision problems, calculate break-even thresholds and compare expected loss, worst case, and regret only when the inputs permit. For writing tasks, preserve the requested purpose and voice. For factual tasks, separate verified facts from uncertainty. Do not expose hidden chain-of-thought; provide a concise, auditable explanation of methods, evidence, assumptions, and conclusions.' }] },
          ],
          config: {
            systemInstruction: baseInstruction + '\n\nDAVIS OMEGA CRITIC AND REVISION PASS: Be skeptical, task-aware, and evidence-based. Correct errors rather than merely blending candidate answers.',
            tools: [{ codeExecution: {} }],
            temperature: 0.1,
          },
        });
        const reviewed = (reviewedResponse.text || '').trim();
        if (!reviewed) throw new Error('Universal critique and revision pass returned an empty answer.');

        const rubricText = typeof omegaRubric === 'string' && omegaRubric.trim()
          ? omegaRubric.trim()
          : JSON.stringify(Array.isArray(plan.rubric) ? plan.rubric : [
              'Correctness', 'Completeness', 'Evidence and calculations', 'Clear assumptions', 'Calibrated conclusion',
            ]);
        const answerKeyText = typeof omegaAnswerKey === 'string' && omegaAnswerKey.trim()
          ? omegaAnswerKey.trim()
          : 'No authoritative answer key supplied. Do not invent one; grade only what can be verified.';
        let judgeResponse: any = null;
        try {
          judgeResponse = await ai.models.generateContent({
          model: modelToUse,
          contents: [
            ...formattedContents,
            { role: 'model' as const, parts: [{ text: reviewed }] },
            { role: 'user' as const, parts: [{ text: 'DAVIS OMEGA INDEPENDENT JUDGE\nTask-specific rubric: ' + rubricText +
              '\nAnswer key: ' + answerKeyText +
              '\nCandidate agreement: ' + (usableCandidates.length === 2 ? 'Two independent candidates were generated; assess whether they materially agree.' : 'Only one usable candidate was generated.') +
              '\nReturn strict JSON only: {"score":0-10,"verdict":"...","strengths":["..."],"errors":["..."],"missing":["..."],"confidence":0-1,"abstain":true|false,"agreement":"...","calculations_verified":true|false,"decision_supported":true|false}. Grade the corrected answer, not its style. If it cannot be verified, lower confidence and recommend abstention or conditional conclusions. Never claim independent verification proves correctness.' }] },
          ],
          config: {
            systemInstruction: 'You are an independent examiner. Be strict, task-specific, evidence-based, and calibrated.',
            temperature: 0.0,
            responseMimeType: 'application/json',
          },
          });
        } catch (judgeError: any) {
          console.warn('Davis Omega assessment unavailable; preserving reviewed answer:', judgeError?.message || judgeError);
        }
        const judgeText = (judgeResponse?.text || '').trim();
        let judge: any = null;
        try { judge = JSON.parse(judgeText); } catch {
          const first = judgeText.indexOf('{');
          const last = judgeText.lastIndexOf('}');
          if (first >= 0 && last > first) {
            try { judge = JSON.parse(judgeText.slice(first, last + 1)); } catch {}
          }
        }
        const validJudge = judge && typeof judge === 'object'
          && Number.isFinite(Number(judge.score))
          && Number.isFinite(Number(judge.confidence))
          && typeof judge.verdict === 'string';
        const safeScore = validJudge ? Math.max(0, Math.min(10, Number(judge.score))) : null;
        const safeConfidence = validJudge ? Math.max(0, Math.min(1, Number(judge.confidence))) : null;
        const finalText = validJudge
          ? reviewed + '\n\n---\n### Davis Omega assessment\n' +
            '**Review score:** ' + safeScore + '/10\n' +
            '**Verdict:** ' + judge.verdict + '\n' +
            (Array.isArray(judge.errors) && judge.errors.length ? '**Issues identified:**\n' + judge.errors.filter((x: unknown) => typeof x === 'string').map((x: string) => '- ' + x).join('\n') + '\n' : '') +
            (Array.isArray(judge.missing) && judge.missing.length ? '**Missing information:**\n' + judge.missing.filter((x: unknown) => typeof x === 'string').map((x: string) => '- ' + x).join('\n') + '\n' : '') +
            '**Judge confidence:** ' + safeConfidence + '  \n' +
            '**Candidate agreement:** ' + String(judge.agreement || 'not reported') + '  \n' +
            '**Calculations verified:** ' + String(judge.calculations_verified === true) + '  \n' +
            '**Decision supported:** ' + String(judge.decision_supported === true) +
            (judge.abstain === true ? '\n\n**Caution:** The judge recommends abstaining from a definitive conclusion.' : '')
          : reviewed + '\n\n---\n*The assessment step did not return valid structured results. The answer is not independently scored.*';
        res.write('data: ' + JSON.stringify({ text: finalText, verification: { enabled: true, passes: 3 + usableCandidates.length, omega: true, universalPipeline: true, candidateCount: usableCandidates.length, judgeIncluded: Boolean(validJudge), webSearchAttempted: plan.needs_web_search === true } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        streamedAnyChunk = true;
        return true;
      }

      const responseStream = await ai.models.generateContentStream({
        model: modelToUse,
        contents: formattedContents,
        config: {
          systemInstruction: systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
          temperature: typeof temperature === 'number' ? temperature : 0.7,
        },
      });

      for await (const chunk of responseStream) {
        const text = chunk.text;
        if (text) {
          streamedAnyChunk = true;
          res.write(`data: ${JSON.stringify({ text })}\n\n`);
        }
      }

      res.write('data: [DONE]\n\n');
      res.end();
      return true;
    } catch (err: any) {
      console.warn(`Model ${modelToUse} failed:`, err?.message || err);
      // If we already sent chunks, we cannot silently switch models
      if (streamedAnyChunk) {
        const errorMsg = formatGeminiError(err);
        res.write(`data: ${JSON.stringify({ error: errorMsg })}\n\n`);
        res.end();
        return true;
      }
      return false;
    }
  };

  try {
    // Attempt 1 with primary model
    const success = await tryStream(primaryModel);
    if (success) return;

    // Attempt 2 with fallback model
    console.log(`Failing over to resilient model ${fallbackModel}...`);
    const fallbackSuccess = await tryStream(fallbackModel);
    if (fallbackSuccess) return;

    // If both failed before streaming any chunk
    res.write(`data: ${JSON.stringify({ error: 'Davis AI is temporarily experiencing high demand across model clusters. Please try again in a moment.' })}\n\n`);
    res.end();
  } catch (error: any) {
    console.error('Unhandled chat stream error:', error);
    const friendlyMessage = formatGeminiError(error);
    res.write(`data: ${JSON.stringify({ error: friendlyMessage })}\n\n`);
    res.end();
  }
});

// Non-streaming chat fallback
app.post('/api/chat/sync', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({
      error: 'GEMINI_API_KEY is not configured on the server. Please add GEMINI_API_KEY to your environment variables or Secrets panel.',
    });
    return;
  }

  const { messages, systemInstruction, temperature, model: requestedModel } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'Messages array is required.' });
    return;
  }

  const formattedContents = formatContentsForGemini(messages);

  if (formattedContents.length === 0) {
    res.status(400).json({ error: 'No valid user messages found.' });
    return;
  }

  const primaryModel = requestedModel === 'gemini-3.8-flash' ? 'gemini-3.8-flash' : 'gemini-3.1-flash-lite';
  const fallbackModel = 'gemini-3.1-flash-lite';

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  try {
    let response;
    try {
      response = await ai.models.generateContent({
        model: primaryModel,
        contents: formattedContents,
        config: {
          systemInstruction: systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
          temperature: typeof temperature === 'number' ? temperature : 0.7,
        },
      });
    } catch (primaryErr) {
      console.warn(`Sync primary model ${primaryModel} failed, trying ${fallbackModel}...`);
      response = await ai.models.generateContent({
        model: fallbackModel,
        contents: formattedContents,
        config: {
          systemInstruction: systemInstruction || DEFAULT_SYSTEM_INSTRUCTION,
          temperature: typeof temperature === 'number' ? temperature : 0.7,
        },
      });
    }

    res.json({ text: response.text || '' });
  } catch (error: any) {
    console.error('Sync generation error:', error);
    res.status(500).json({ error: formatGeminiError(error) });
  }
});

// Real-time web research endpoint with Google Search grounding and source citations.
app.post('/api/research', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { query, context } = req.body || {};
  if (!query || typeof query !== 'string' || !query.trim()) {
    res.status(400).json({ error: 'A research question is required.' });
    return;
  }

  const ai = new GoogleGenAI({ apiKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
  const researchInput = context?.trim()
    ? `Research the user's question using current, reliable web sources. Provide a clear synthesis, distinguish facts from uncertainty, and cite important claims. For requests about people, use only information clearly available from public sources and relevant to the request; do not infer sensitive personal traits or provide home addresses, private contact details, credentials, or private communications. If several people share a name and identity cannot be confirmed, clearly explain the ambiguity instead of combining their details. User question: ${query.trim()}\\nAdditional context: ${context.trim()}`
    : `Research the user's question using current, reliable web sources. Provide a clear synthesis, distinguish facts from uncertainty, and cite important claims. For requests about people, use only information clearly available from public sources and relevant to the request; do not infer sensitive personal traits or provide home addresses, private contact details, credentials, or private communications. If several people share a name and identity cannot be confirmed, clearly explain the ambiguity instead of combining their details. User question: ${query.trim()}`;

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-3.8-flash',
      input: researchInput,
      tools: [{ type: 'google_search' }],
    });

    let text = interaction.output_text || '';
    const sources: Array<{ title: string; url: string }> = [];

    for (const step of interaction.steps || []) {
      if (step.type !== 'model_output') continue;
      for (const block of step.content || []) {
        if (block.type !== 'text') continue;
        if (!text && typeof block.text === 'string') text = block.text;
        for (const annotation of block.annotations || []) {
          if (annotation.type === 'url_citation' && annotation.url) {
            const source = { title: annotation.title || annotation.url, url: annotation.url };
            if (!sources.some((s) => s.url === source.url)) sources.push(source);
          }
        }
      }
    }

    res.json({ text, sources: sources.slice(0, 12), model: 'gemini-3.8-flash', grounded: true });
  } catch (error: any) {
    console.error('Research error:', error);
    const rawMessage = String(error?.message || error || '');
    const statusCode = Number(error?.status || error?.statusCode || 0);
    const isQuotaOrRateLimit = statusCode === 429
      || /\\b429\\b|too_many_requests|resource_exhausted|quota/i.test(rawMessage);

    if (isQuotaOrRateLimit) {
      const retryAfterHeader = error?.headers?.['retry-after']
        || error?.headers?.get?.('retry-after');
      const retryAfterSeconds = Number(retryAfterHeader);
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        res.setHeader('Retry-After', String(Math.min(retryAfterSeconds, 300)));
      }
      res.status(429).json({
        error: 'Davis AI web research has reached its current provider limit. Your regular chat is still available. Please try this research request again later.',
      });
      return;
    }

    res.status(502).json({ error: formatGeminiError(error) });
  }
});

// AI video planning endpoint. It creates a structured storyboard; the browser renderer turns it into a video.
function buildECDCourseworkPlan() {
  return {
    title: 'AI & Basic Prompting for ECD Teachers',
    hook: 'AI can help teachers plan better lessons when we give it clear instructions and check the result.',
    scenes: [
      {
        title: 'AI for Early Childhood Teachers',
        narration: 'Hello teachers at His Grace Nursery School, Bahai Road, Kampala. This short guide introduces Artificial Intelligence and basic prompting skills you can use in early childhood teaching.',
        visual: 'Title slide with His Grace Nursery School, Kampala; friendly nursery teacher, cartoon children, ABC blocks and learning icons.',
        seconds: 14
      },
      {
        title: 'What Is AI?',
        narration: 'Artificial Intelligence, or AI, is technology that can learn from information and generate useful responses. For teachers, it can support lesson planning, activities, stories, questions and learning materials.',
        visual: 'Simple AI definition beside a phone, books, crayons, numbers and a smiling nursery teacher.',
        seconds: 14
      },
      {
        title: 'How to Access an AI Tool',
        narration: 'On a phone or computer, open your browser and visit ChatGPT or Google Gemini. Sign in if required, type your instruction in the chat box, then submit it and review the response.',
        visual: 'Clean phone-and-computer access demonstration: browser, ChatGPT or Gemini, chat box and submit action.',
        seconds: 16
      },
      {
        title: 'Weak Prompt vs Better Prompt',
        narration: 'A weak prompt says: Create a lesson about numbers. A better prompt says: Prepare a 30-minute lesson on numbers 1 to 5 for children aged 4 to 5, using safe local materials, simple language, play-based activities, objectives and assessment.',
        visual: 'Split-screen prompt comparison. Left: weak prompt. Right: detailed prompt with age, topic, time, materials, activities and assessment.',
        seconds: 16
      },
      {
        title: 'A Simple Prompt Formula',
        narration: 'Build stronger prompts with five parts: Role, Task, Audience, Details and Format. For example: Act as an experienced nursery teacher; prepare a numbers lesson for four-to-five-year-olds; include local materials, activities and assessment in a clear lesson-plan format.',
        visual: 'Large five-part formula: ROLE + TASK + AUDIENCE + DETAILS + FORMAT, with simple nursery icons.',
        seconds: 14
      },
      {
        title: 'Teaching Practice I',
        narration: 'For Teaching Practice One, ask AI to create a simple lesson plan on colours for children aged three to four. Request objectives, materials, activities and assessment, then adapt the ideas to your classroom.',
        visual: 'Teaching Practice I card: colours lesson, age 3–4, objectives, materials, activities and assessment; crayons and colour cards.',
        seconds: 14
      },
      {
        title: 'Teaching Practice II & III',
        narration: 'For Teaching Practice Two, request learner-centred activities for shapes, including teacher instructions and expected learner responses. For Teaching Practice Three, request a numbers one-to-ten lesson, teaching aids, assessment questions and a teacher reflection.',
        visual: 'Two classroom cards: TP II shapes activities and TP III numbers one-to-ten materials, activities, assessment and reflection.',
        seconds: 12
      },
      {
        title: 'Use AI Responsibly',
        narration: 'Always check AI output for accuracy, age-appropriateness, inclusion and curriculum relevance. Never enter children’s private information. AI is a teaching assistant, not a replacement for professional judgement. Thank you.',
        visual: 'Responsible-AI checklist with privacy shield, curriculum book, teacher reviewing AI output and happy children.',
        seconds: 12
      }
    ],
    closing: 'Use clear prompts, review every AI response, and keep children safe. Thank you.',
    closingSeconds: 8
  };
}


app.post('/api/video/plan', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { topic, audience, duration, style } = req.body || {};
  if (!topic || typeof topic !== 'string') {
    res.status(400).json({ error: 'A video topic is required.' });
    return;
  }

  const isECDCoursework = /His Grace Nursery|Bahai Road|Early Childhood Development|basic prompting/i.test(topic);

  if (isECDCoursework && Number(duration) === 120) {
    res.json(buildECDCourseworkPlan());
    return;
  }

  const requestedDuration = Math.min(180, Math.max(60, Number(duration) || 90));
  const sceneCount = requestedDuration <= 60 ? 5 : requestedDuration <= 90 ? 6 : 8;
  const closingSeconds = requestedDuration <= 60 ? 5 : requestedDuration <= 90 ? 6 : 8;
  const sceneSecondsTotal = requestedDuration - closingSeconds;

  const prompt = `Create a concise educational video storyboard.
Topic: ${topic}
Audience: ${audience || 'general audience'}
Target duration: ${requestedDuration} seconds
Style: ${style || 'Educational and engaging'}

Return ONLY valid JSON with this exact shape:
{
  "title": "short video title",
  "hook": "one-sentence opening hook",
  "scenes": [
    {
      "title": "scene title",
      "narration": "short spoken narration",
      "visual": "short description of what should appear on screen",
      "seconds": 10
    }
  ],
  "closing": "short closing message"
}

Use exactly ${sceneCount} scenes. Their seconds values should add up to exactly ${sceneSecondsTotal} seconds in total. The closing is exactly ${closingSeconds} seconds. Keep narration natural and short enough to fit each scene. Make the visual descriptions clear enough for a future AI image/video generator. Do not use markdown fences.`;

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    let response;
    try {
      response = await ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          systemInstruction: 'You are Davis AI Video Director. Return strict JSON only without markdown code fences.',
          temperature: 0.7,
          responseMimeType: 'application/json',
        },
      });
    } catch (primaryErr) {
      console.warn('Video plan primary model failed, falling back to gemini-flash-latest:', primaryErr);
      response = await ai.models.generateContent({
        model: 'gemini-flash-latest',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          systemInstruction: 'You are Davis AI Video Director. Return strict JSON only without markdown code fences.',
          temperature: 0.7,
          responseMimeType: 'application/json',
        },
      });
    }

    const raw = (response.text || '').trim();
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
    const plan = JSON.parse(cleaned);

    if (!plan.title || !Array.isArray(plan.scenes) || plan.scenes.length !== sceneCount || typeof plan.closing !== 'string') {
      throw new Error(`The AI returned an incomplete storyboard. Expected exactly ${sceneCount} scenes.`);
    }

    // Normalize the AI plan so the browser renderer always has a deterministic total duration.
    const rawScenes = plan.scenes.map((scene: any) => ({
      title: typeof scene?.title === 'string' && scene.title.trim() ? scene.title.trim() : 'Scene',
      narration: typeof scene?.narration === 'string' ? scene.narration.trim() : '',
      visual: typeof scene?.visual === 'string' ? scene.visual.trim() : '',
      seconds: Number(scene?.seconds) || 1,
    }));

    const evenSeconds = Math.floor(sceneSecondsTotal / sceneCount);
    let remainder = sceneSecondsTotal - evenSeconds * sceneCount;
    plan.scenes = rawScenes.map((scene: any) => {
      const seconds = evenSeconds + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder -= 1;
      return { ...scene, seconds };
    });
    plan.closingSeconds = closingSeconds;
    res.json(plan);
  } catch (error: any) {
    console.error('Video planning error:', error);
    res.status(500).json({ error: formatGeminiError(error) });
  }
});

// Voice to language accent mapping for rich variety of voice tones
const VOICE_LANG_MAP: Record<string, string> = {
  Puck: 'en-us',   // Warm, friendly US voice
  Charon: 'en-uk', // Deep, calm UK voice
  Kore: 'en-au',   // Articulate, crisp AU voice
  Fenrir: 'en-ca', // Bold, energetic Canadian voice
  Zephyr: 'en',    // Smooth, international voice
  Aoede: 'en-us',  // Expressive, musical voice
};

let geminiTtsCooldownUntil = 0;

// Helper for resilient text-to-speech fallback with voice accents
async function fallbackSynthesizeSpeech(text: string, voiceName = 'Puck'): Promise<string> {
  const lang = VOICE_LANG_MAP[voiceName] || 'en-us';
  const clean = text.replace(/[*_#`~]/g, '').trim();
  const words = clean.split(/\s+/);
  const parts: string[] = [];
  let current = '';
  for (const w of words) {
    if ((current + ' ' + w).length > 130) {
      if (current) parts.push(current);
      current = w;
    } else {
      current = current ? current + ' ' + w : w;
    }
  }
  if (current) parts.push(current);

  const buffers: Buffer[] = [];
  for (const p of parts) {
    try {
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(p)}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
      if (res.ok) {
        const arr = await res.arrayBuffer();
        buffers.push(Buffer.from(arr));
      }
    } catch (e) {
      console.warn('TTS part fetch warning:', e);
    }
  }
  return Buffer.concat(buffers).toString('base64');
}

// AI Video Narration (TTS) endpoint
app.post('/api/video/tts', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  const { text, voiceName } = req.body || {};
  if (!text || typeof text !== 'string') {
    res.status(400).json({ error: 'Text is required for TTS synthesis.' });
    return;
  }

  const selectedVoice = voiceName || 'Puck';

  // 1. Try Gemini TTS if API key is present and not currently on quota cooldown
  if (apiKey && apiKey.trim() !== '' && Date.now() > geminiTtsCooldownUntil) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-tts',
        contents: [{ role: 'user', parts: [{ text: text.slice(0, 1200) }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: selectedVoice },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) {
        res.json({
          audioBase64: base64Audio,
          mimeType: response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.mimeType || 'audio/wav',
        });
        return;
      }
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      if (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota')) {
        geminiTtsCooldownUntil = Date.now() + 15 * 60 * 1000; // 15 min cooldown for quota exhaustion
        console.warn('Gemini TTS quota reached, activating high-speed accent speech fallback.');
      } else {
        console.warn('Gemini TTS unavailable, switching to high-speed accent speech fallback:', errMsg);
      }
    }
  }

  // 2. Resilient speech synthesis fallback (Instant response with natural accents)
  try {
    const fallbackBase64 = await fallbackSynthesizeSpeech(text, selectedVoice);
    if (fallbackBase64 && fallbackBase64.length > 0) {
      res.json({ audioBase64: fallbackBase64, mimeType: 'audio/mpeg' });
      return;
    }
  } catch (fallbackErr: any) {
    console.error('Speech synthesis fallback failed:', fallbackErr);
  }

  res.status(500).json({ error: 'Failed to synthesize narration audio.' });
});

// Google Veo AI Video generation (Start operation)
app.post('/api/video/veo', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { prompt, resolution, aspectRatio } = req.body || {};
  if (!prompt || typeof prompt !== 'string') {
    res.status(400).json({ error: 'Prompt is required for Veo generation.' });
    return;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const operation = await ai.models.generateVideos({
      model: 'veo-3.1-lite-generate-preview',
      prompt,
      config: {
        numberOfVideos: 1,
        resolution: resolution === '1080p' ? '1080p' : '720p',
        aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
      },
    });

    res.json({ operationName: operation.name });
  } catch (err: any) {
    console.error('Veo video generation error:', err);
    res.status(500).json({ error: err?.message || 'Failed to start Veo video generation.' });
  }
});

// Google Veo AI Video generation (Poll status)
app.post('/api/video/veo/status', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { operationName } = req.body || {};
  if (!operationName) {
    res.status(400).json({ error: 'operationName is required.' });
    return;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const op = new GenerateVideosOperation();
    op.name = operationName;
    const updated = await ai.operations.getVideosOperation({ operation: op });
    res.json({ done: Boolean(updated.done), error: updated.error });
  } catch (err: any) {
    console.error('Veo video status error:', err);
    res.status(500).json({ error: err?.message || 'Failed to check Veo operation status.' });
  }
});

// Google Veo AI Video generation (Download video)
app.post('/api/video/veo/download', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { operationName } = req.body || {};
  if (!operationName) {
    res.status(400).json({ error: 'operationName is required.' });
    return;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const op = new GenerateVideosOperation();
    op.name = operationName;
    const updated = await ai.operations.getVideosOperation({ operation: op });
    const uri = updated.response?.generatedVideos?.[0]?.video?.uri;
    if (!uri) {
      res.status(404).json({ error: 'Video URI not found or video generation incomplete.' });
      return;
    }

    const videoRes = await fetch(uri, {
      headers: { 'x-goog-api-key': apiKey },
    });
    res.setHeader('Content-Type', 'video/mp4');
    const arrayBuffer = await videoRes.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (err: any) {
    console.error('Veo video download error:', err);
    res.status(500).json({ error: err?.message || 'Failed to download Veo video.' });
  }
});

// Realistic Video Generation endpoint (synchronous wait & stream for RealisticVideoButton)
app.post('/api/video/realistic', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { prompt, resolution, aspectRatio } = req.body || {};
  if (!prompt || typeof prompt !== 'string') {
    res.status(400).json({ error: 'Prompt is required for realistic video generation.' });
    return;
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const operation = await ai.models.generateVideos({
      model: 'veo-3.1-lite-generate-preview',
      prompt,
      config: {
        numberOfVideos: 1,
        resolution: resolution === '1080p' ? '1080p' : '720p',
        aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9',
      },
    });

    const op = new GenerateVideosOperation();
    op.name = operation.name;
    let completed = false;
    let attempts = 0;

    while (!completed && attempts < 36) {
      await new Promise((r) => setTimeout(r, 5000));
      attempts++;
      const updated = await ai.operations.getVideosOperation({ operation: op });
      if (updated.done) {
        if (updated.error) {
          throw new Error((updated.error as any)?.message || String(updated.error) || 'Veo generation failed.');
        }
        const uri = updated.response?.generatedVideos?.[0]?.video?.uri;
        if (!uri) throw new Error('Video URI not found from Veo.');
        const videoRes = await fetch(uri, { headers: { 'x-goog-api-key': apiKey } });
        res.setHeader('Content-Type', 'video/mp4');
        const arrayBuffer = await videoRes.arrayBuffer();
        res.send(Buffer.from(arrayBuffer));
        return;
      }
    }
    throw new Error('Video generation timed out. Please try again.');
  } catch (err: any) {
    console.error('Realistic video error:', err);
    res.status(500).json({
      error: err?.message?.includes('quota') || err?.message?.includes('RESOURCE_EXHAUSTED')
        ? 'Google Veo requires a paid API key with video quota. Please use Davis AI Video Studio (Narrated Producer) for instant playback.'
        : err?.message || 'Failed to generate realistic video.',
    });
  }
});

// Native Gemini image generation (Nano Banana 2)
app.post('/api/image/generate', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim() === '') {
    res.status(400).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
    return;
  }

  const { prompt, aspectRatio, imageSize } = req.body || {};
  if (!prompt || typeof prompt !== 'string') {
    res.status(400).json({ error: 'Prompt is required for image generation.' });
    return;
  }

  const allowedRatios = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9'];
  const allowedSizes = ['1K', '2K', '4K'];
  const ratio = allowedRatios.includes(aspectRatio) ? aspectRatio : '1:1';
  const size = allowedSizes.includes(imageSize) ? imageSize : '1K';

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
    const interaction = await ai.interactions.create({
      model: 'gemini-3.1-flash-image',
      input: prompt.trim(),
      response_format: {
        type: 'image',
        mime_type: 'image/png',
        aspect_ratio: ratio,
        image_size: size,
      },
    });

    const image = interaction.output_image;
    if (!image?.data) {
      throw new Error('The image model returned no image.');
    }

    res.json({ image: image.data, mimeType: image.mime_type || 'image/png' });
  } catch (err: any) {
    console.error('Image generation error:', err);
    res.status(500).json({
      error: err?.message?.includes('quota') || err?.message?.includes('RESOURCE_EXHAUSTED')
        ? 'Image generation quota is unavailable for this API key. Please check your Gemini API billing/quota.'
        : err?.message || 'Failed to generate image.',
    });
  }
});

// Setup Vite middlewares in development or static serving in production
async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';

  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Davis AI server listening on http://0.0.0.0:${PORT} (${isDev ? 'development' : 'production'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
