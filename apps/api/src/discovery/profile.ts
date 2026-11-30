import { extractJson } from '../ai/context.js';
import type { AiService } from '../ai/service.js';

const SYSTEM = `You help a business owner write the instructions for an AI employee that chats with the business's customers.
You receive material from the business itself: its recent social media posts, website text and confirmed facts.
Write ONLY what the material supports. Do NOT invent products, prices, offers, hours, addresses or claims. If something is unknown, leave it out.
Return a JSON object:
{
  "description": "<instructions for the employee: what the business is, who its customers are, what it sells/offers (without prices), what customers usually ask about, how to help them, what to hand to a human. 150-400 words. Written as direct instructions (\\"You are...\\", \\"When a customer...\\")>",
  "personality": "<how the employee should sound, learned from the business's own posts: tone, formality, humour, emojis, typical phrases. 40-120 words>",
  "topics": ["<up to 8 short topics the business talks about>"],
  "language": "ar" | "en" | "auto",
  "dialect": "egyptian" | "gulf" | "levantine" | "maghrebi" | "msa" | "none"
}
Write description and personality in the same language the business writes in (Arabic business -> Arabic, using its dialect).`;

export interface ProfileSuggestion { description: string; personality: string; topics: string[]; language: 'ar' | 'en' | 'auto'; dialect: string }

export async function suggestProfile(ai: AiService, ctx: { tenantId: string; model?: string }, input: { businessName: string; employeeName: string; jobTitle: string; posts: string[]; pages: string[]; facts: string[] }): Promise<ProfileSuggestion> {
  const parts = [
    `Business: ${input.businessName}`,
    `The AI employee: ${input.employeeName}${input.jobTitle ? `, ${input.jobTitle}` : ''}`,
    input.posts.length ? `## Recent posts (newest first)\n${input.posts.map((p, i) => `[${i + 1}] ${p}`).join('\n\n')}` : '',
    input.pages.length ? `## Website / document text\n${input.pages.join('\n\n---\n\n')}` : '',
    input.facts.length ? `## Confirmed facts (names only)\n${input.facts.join('; ')}` : '',
  ].filter(Boolean).join('\n\n');
  const res = await ai.complete({ tenantId: ctx.tenantId, purpose: 'extraction' }, { model: ctx.model ?? ai.defaultModel, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: parts.slice(0, 28000) }], temperature: 0.3, maxTokens: 1800, json: true });
  const j = extractJson(res.text) as Partial<ProfileSuggestion>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return {
    description: str(j.description, 20000),
    personality: str(j.personality, 20000),
    topics: Array.isArray(j.topics) ? j.topics.filter((t): t is string => typeof t === 'string').map((t) => t.slice(0, 60)).slice(0, 8) : [],
    language: j.language === 'ar' || j.language === 'en' ? j.language : 'auto',
    dialect: typeof j.dialect === 'string' && ['egyptian', 'gulf', 'levantine', 'maghrebi', 'msa', 'none'].includes(j.dialect) ? j.dialect : 'none',
  };
}
