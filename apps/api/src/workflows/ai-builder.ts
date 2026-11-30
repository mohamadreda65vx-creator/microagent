/**
 * AI workflow builder: turns a sentence into a draft graph.
 * The model only PROPOSES; the draft is converted into the editor's graph, checked by the same validator that guards
 * saving/activating, and returned for the person to review. Nothing is saved or activated here.
 * The model can only use the node catalogue in graph.ts, so things like Google Sheets or social-media posting
 * cannot be produced: they are reported back in `unsupported` instead of being faked.
 */
import { z } from 'zod';
import { extractJson } from '../ai/context.js';
import { ACTION_KINDS, CONDITION_OPS, HANDLES, NODE_TYPES, TRIGGER_KINDS, graphSchema, validateGraph, type Graph, type Issue, type NodeType, type ValidationEnv } from './graph.js';

const spec = z.object({
  explanation: z.string().max(1500).default(''),
  unsupported: z.array(z.string().max(300)).max(10).default([]),
  nodes: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/), type: z.enum(NODE_TYPES), config: z.record(z.string(), z.unknown()).default({}) })).max(40),
  edges: z.array(z.object({ from: z.string(), handle: z.string().max(20).optional(), to: z.string() })).max(100),
});

export function buildBuilderPrompt(request: string, env: { employees: Array<{ id: string; name: string; jobTitle: string; status: string }>; workflows: Array<{ id: string; name: string }>; channels: Array<{ id: string; name: string; type: string; status: string }> }, current: Graph | null): ChatLike[] {
  const handles = NODE_TYPES.map((t) => `${t}: ${HANDLES[t].join(', ')}`).join('; ');
  const system = [
    'You design automation workflows for a customer-service platform. Output ONLY a JSON object.',
    'You may use ONLY these node types and settings. There is no ready-made node for Google Sheets, Excel, email, Slack or social-media posting. They can only be reached through the http_request node (any web API or webhook, e.g. a Google Apps Script web app, Zapier/Make/n8n webhook, Airtable, a CRM) and ONLY when the user gave you the address; never invent a URL or API key: use a clearly marked placeholder like https://REPLACE-ME.example.com/hook and list in "unsupported" what the person must fill in. Anything else that is not possible: do NOT invent a node, describe it in "unsupported".',
    `Node types and their output handles: ${handles}.`,
    `trigger config: {"kind": one of ${TRIGGER_KINDS.join('|')}, "platforms"?: [telegram|whatsapp|messenger|instagram|website], "containsAny"?: [words], "toStatus"?: new|lead|customer|inactive}`,
    `ai_agent config: {"employeeId": <one id from the list>, "mode": "text"|"choice", "prompt": "...", "outputVar": "snake_case", "choices"?: [2-8 short options] (choice mode)}. The result is read later as {{vars.<outputVar>}}.`,
    `action config: {"kind": one of ${ACTION_KINDS.join('|')}} plus: send_message→"text"; add_tag/remove_tag→"tag"; set_customer_status→"status" (new|lead|customer|inactive); set_conversation_status→"status" (open|pending|resolved); handoff_to_human→"reason"; add_note→"note".`,
    `condition config: {"match":"all"|"any","rules":[{"left":"{{vars.x}}","op": one of ${CONDITION_OPS.join('|')},"right":"value"}]}. Outputs true / false.`,
    'delay config: {"amount": int, "unit": "minutes"|"hours"|"days"} (max 30 days).',
    'notification config: {"roles": ["owner"|"admin"|"manager"], "title": "...", "body": "..."}.',
    'human_task config: {"title","instructions","assigneeRole": "owner"|"admin"|"manager","dueHours"?: int}. Outputs approved / rejected / timeout.',
    'loop config: {"source":"count","count":n} or {"source":"list","listVar":"trigger.items"}. Outputs body / done. The last step of the body MUST have an edge back to the loop node.',
    'subprocess config: {"workflowId": <id from the list below>}.',
    'http_request config: {"method":"GET|POST|PUT|PATCH|DELETE","url":"https://...","headers":[{"name":"Authorization","value":"Bearer ..."}]?,"body":"<JSON text with {{placeholders}}>"?,"outputVar":"snake_case","timeoutSeconds"?:1-30}. Outputs: out (2xx answer, saved as {{vars.<outputVar>.body}} / .status) and error (any failure). Connect error to a notification when it matters.',
    `channel_message config: {"channelId": <id from the list below>, "to": "<fixed phone with country code e.g. 201001234567, WhatsApp group id ending @g.us, or Telegram chat id>", "text": "..."}. It messages the BUSINESS OWNER / team, never customers. Outputs out / error. Use it for "send me the customer's data on WhatsApp / to the team group".`,
    'Trigger kind new_contact fires when a customer writes for the first time.',
    'Variables usable in text: {{trigger.message.text}}, {{trigger.platform}}, {{customer.name}}, {{customer.first_name}}, {{customer.phone}}, {{customer.status}}, {{customer.tags}}, {{conversation.status}}, {{loop.item}}, {{loop.number}}, {{vars.<outputVar>}}.',
    'Rules: exactly one trigger, id "trigger". Every node must be reachable from it. Each output handle goes to at most one node. No cycles except through a loop. Keep it as small as the request allows. Write customer-facing texts in the language of the request.',
    `AI employees you may use (copy ids exactly): ${env.employees.length ? env.employees.map((e) => `${e.id} | ${e.name}${e.jobTitle ? ` (${e.jobTitle})` : ''} | ${e.status}`).join('; ') : 'NONE — do not use ai_agent nodes; mention it in "unsupported".'}`,
    `Connected channels (for channel_message, WhatsApp/Telegram only): ${env.channels.filter((c) => ['whatsapp', 'telegram'].includes(c.type)).map((c) => `${c.id} | ${c.name} (${c.type}, ${c.status})`).join('; ') || 'NONE — do not use channel_message; mention in "unsupported" that a WhatsApp or Telegram channel must be connected first.'}`,
    env.workflows.length ? `Other workflows usable in subprocess (workflowId): ${env.workflows.map((w) => `${w.id} | ${w.name}`).join('; ')}` : 'There are no other workflows: do not use subprocess.',
    'Output shape: {"explanation":"2-4 plain sentences on what this workflow does","unsupported":["things asked for that this platform cannot do"],"nodes":[{"id":"trigger","type":"trigger","config":{...}}],"edges":[{"from":"trigger","handle":"out","to":"n1"}]}',
  ].join('\n');
  const user = current && current.nodes.length > 1
    ? `Current workflow (modify it as asked, keep what is not mentioned):\n${JSON.stringify({ nodes: current.nodes.map((n) => ({ id: n.id, type: n.type, config: n.data })), edges: current.edges.map((e) => ({ from: e.source, handle: e.sourceHandle ?? undefined, to: e.target })) })}\n\nRequest: ${request}`
    : `Request: ${request}`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}
type ChatLike = { role: 'system' | 'user' | 'assistant'; content: string };

/** Left-to-right layout by distance from the trigger. */
function layout(ids: string[], edges: Array<{ from: string; to: string }>): Map<string, { x: number; y: number }> {
  const depth = new Map<string, number>([['trigger', 0]]);
  const q = ['trigger'];
  while (q.length) { const a = q.shift()!; for (const e of edges) if (e.from === a && !depth.has(e.to)) { depth.set(e.to, depth.get(a)! + 1); q.push(e.to); } }
  const col = new Map<number, number>();
  const pos = new Map<string, { x: number; y: number }>();
  for (const id of ids) { const d = depth.get(id) ?? 0; const row = col.get(d) ?? 0; col.set(d, row + 1); pos.set(id, { x: 80 + d * 300, y: 120 + row * 170 }); }
  return pos;
}

export function specToGraph(raw: unknown): { graph: Graph; explanation: string; unsupported: string[] } {
  const s = spec.parse(raw);
  const ids = new Set<string>();
  const nodes = s.nodes.filter((n) => (ids.has(n.id) ? false : (ids.add(n.id), true)));
  const pos = layout(nodes.map((n) => n.id), s.edges);
  const graph: Graph = graphSchema.parse({
    nodes: nodes.map((n) => ({ id: n.id, type: n.type, position: pos.get(n.id) ?? { x: 80, y: 120 }, data: n.config })),
    edges: s.edges.map((e, i) => {
      const src = nodes.find((n) => n.id === e.from);
      return { id: `e_ai${i}`, source: e.from, target: e.to, sourceHandle: e.handle ?? (src ? HANDLES[src.type as NodeType][0] : 'out') };
    }),
  });
  return { graph, explanation: s.explanation, unsupported: s.unsupported };
}

export interface AiBuildResult { graph: Graph; issues: Issue[]; explanation: string; unsupported: string[]; attempts: number }

export async function generateWorkflow(
  complete: (messages: ChatLike[]) => Promise<string>,
  request: string,
  env: ValidationEnv & { employeeList: Array<{ id: string; name: string; jobTitle: string; status: string }>; workflowList: Array<{ id: string; name: string }>; channelList: Array<{ id: string; name: string; type: string; status: string }> },
  current: Graph | null,
): Promise<AiBuildResult> {
  const messages = buildBuilderPrompt(request, { employees: env.employeeList, workflows: env.workflowList, channels: env.channelList }, current);
  let last: { graph: Graph; explanation: string; unsupported: string[] } | null = null;
  let issues: Issue[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await complete(messages);
    let parsed: ReturnType<typeof specToGraph> | null = null;
    let problem = '';
    try { parsed = specToGraph(extractJson(text)); } catch (e) { problem = e instanceof Error ? e.message.slice(0, 400) : 'invalid JSON'; }
    if (parsed) {
      last = parsed;
      issues = validateGraph(parsed.graph, env);
      const errs = issues.filter((i) => i.level === 'error');
      if (!errs.length) return { ...parsed, issues, attempts: attempt };
      problem = errs.slice(0, 6).map((i) => `${i.nodeId ? i.nodeId + ': ' : ''}${i.message}`).join(' | ');
    }
    messages.push({ role: 'assistant', content: text }, { role: 'user', content: `That draft has problems: ${problem}. Return the corrected full JSON only.` });
  }
  if (!last) throw new Error('The AI did not return a usable workflow. Try describing it in simpler steps.');
  return { ...last, issues, attempts: 2 };
}
void CONDITION_OPS;
