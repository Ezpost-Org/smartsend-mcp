// The tool surface exposed to a model - a 1:1 mapping onto the SmartSend
// integration API (the same endpoints the Make custom app uses), so the two
// surfaces can never drift apart: both speak the same semantics.
//
// Sending is this product's purpose - the API exists to message customers.
// Tools that put a message on a real person's phone are marked destructive
// so MCP clients can ask before running them, and so are the flow tools that
// change what a live flow says to customers, turn a flow on or off, restore
// an older version or delete one. Everything else is tagged read-only or left
// as a plain write. validate_flow is a POST but read-only: a dry run that
// saves nothing.
//
// Deliberately not exposed:
//   - /messages/send-template-base64 and /uploads/sign - multipart file
//     uploads do not fit MCP text tools; pass a public headerMediaUrl instead
//   - /conversations/labels/set-bulk and /conversations/set-custom-field -
//     both are covered by the tag tools and set_custom_fields
//   - /rpc-options and /rpc/flag-colors - Make UI plumbing; the flag enum is
//     inlined in set_flag

import { z } from 'zod';

/** Input has passed the tool's own zod schema before `call` sees it. */
export type ToolInput = Record<string, unknown>;

export type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  /** True when the tool immediately reaches a real person's device, or changes what a live flow does. */
  destructive: boolean;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  /** Builds the HTTP call from already-validated input. */
  call: (input: ToolInput) => { method: string; path: string; body?: unknown };
};

const phone = z
  .string()
  .min(3)
  .describe('Customer phone in international format, e.g. 972501234567.');

const query = (params: Record<string, unknown>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      search.set(key, value.map(String).join(','));
      continue;
    }
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Drop undefined values so bodies stay minimal and exactOptional-safe. */
const body = (input: ToolInput): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
};

// --- template submission ----------------------------------------------------
// create_template takes a flat, model-friendly shape and builds the Meta
// components exactly the way the SmartSend template builder does (lower-case
// component types, examples in body_text/header_text), so a template made
// through MCP is indistinguishable from one made in the app.

const placeholderCount = (text: string): number => {
  const positions = new Set<number>();
  for (const match of text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) positions.add(Number(match[1]));
  const sorted = [...positions].sort((a, b) => a - b);
  sorted.forEach((position, index) => {
    if (position !== index + 1) {
      throw new Error(
        `Placeholders must be numbered {{1}}, {{2}}, ... with no gaps; found {{${position}}} where {{${index + 1}}} was expected.`,
      );
    }
  });
  return sorted.length;
};

const templateButton = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('quick_reply'),
    text: z.string().min(1).max(25).describe('Button label, up to 25 characters.'),
  }),
  z.object({
    type: z.literal('url'),
    text: z.string().min(1).max(25),
    url: z
      .string()
      .url()
      .describe('https URL. May end with {{1}} for a per-recipient suffix (filled at send time via urlButtonParams).'),
    example: z
      .string()
      .url()
      .optional()
      .describe('Required when url ends with {{1}}: the full URL with a sample value, e.g. https://shop.example/orders/1234.'),
  }),
  z.object({
    type: z.literal('phone'),
    text: z.string().min(1).max(25),
    phoneNumber: z.string().min(5).describe('International format, e.g. +972501234567.'),
  }),
]);

type TemplateButton = z.infer<typeof templateButton>;

function buildTemplateComponents(input: ToolInput): unknown[] {
  const components: Record<string, unknown>[] = [];
  const header = input.header as
    | { type: 'text'; text: string; example?: string }
    | { type: 'image' | 'video' | 'document'; mediaUrl: string }
    | undefined;
  if (header !== undefined) {
    if (header.type === 'text') {
      const count = placeholderCount(header.text);
      if (count > 1) throw new Error('A text header can hold at most one placeholder, {{1}}.');
      if (count === 1 && header.example === undefined) {
        throw new Error('The header uses {{1}}, so header.example (a sample value) is required.');
      }
      components.push({
        type: 'header',
        format: 'text',
        text: header.text,
        ...(count === 1 ? { example: { header_text: [header.example] } } : {}),
      });
    } else {
      components.push({ type: 'header', format: header.type });
    }
  }

  const bodyText = String(input.body);
  const variables = (input.variables as { example: string; name?: string }[] | undefined) ?? [];
  const count = placeholderCount(bodyText);
  if (variables.length !== count) {
    throw new Error(
      `The body has ${count} placeholder(s) but ${variables.length} variable(s) were given - pass one { example } per placeholder, in order.`,
    );
  }
  components.push({
    type: 'body',
    text: bodyText,
    ...(count > 0 ? { example: { body_text: [variables.map((v) => v.example)] } } : {}),
  });

  if (typeof input.footer === 'string' && input.footer.length > 0) {
    components.push({ type: 'footer', text: input.footer });
  }

  const buttons = (input.buttons as TemplateButton[] | undefined) ?? [];
  if (buttons.length > 0) {
    components.push({
      type: 'buttons',
      buttons: buttons.map((button) => {
        if (button.type === 'quick_reply') return { type: 'QUICK_REPLY', text: button.text };
        if (button.type === 'phone') {
          return { type: 'PHONE_NUMBER', text: button.text, phone_number: button.phoneNumber };
        }
        const dynamic = /\{\{\s*1\s*\}\}$/.test(button.url);
        if (dynamic && button.example === undefined) {
          throw new Error(`The "${button.text}" button URL ends with {{1}}, so its example (a full sample URL) is required.`);
        }
        return {
          type: 'URL',
          text: button.text,
          url: button.url,
          ...(dynamic ? { example: [button.example] } : {}),
        };
      }),
    });
  }
  return components;
}

// --- flows -----------------------------------------------------------------
// Flow management over the API's /flows routes. A flow is stored the way
// the SmartSend flow builder saves it (steps = nodes, connections = edges),
// so an agent and a person edit the same thing. Writes take the revision
// get_flow returned and are validated by the server exactly like a save in
// the builder.

const flowId = z.string().min(1).describe('Flow id from list_flows.');
const path = (id: unknown): string => encodeURIComponent(String(id));

const flowTrigger = z
  .object({
    type: z
      .enum([
        'keyword', 'firstMessage', 'conversationReopened', 'anyMessage', 'outsideBusinessHours', 'inactivity',
        'tagAdded', 'tagRemoved', 'conversationClosed', 'messageError', 'livechat', 'nutrical', 'webhook', 'schedule',
        'companyRegistered', 'trialStarted', 'firstPlanPaid', 'planCancelled', 'paymentFailed', 'contactsUsage90',
        'contactsLimitReached', 'contactsGraceEnded', 'messagesUsage90', 'messagesLimitReached', 'messagesGraceEnded',
      ])
      .describe('What starts the flow; describe_flow_steps explains each type.'),
    keywords: z.array(z.string()).optional().describe('keyword: at least one keyword.'),
    matchType: z.enum(['contains', 'equals', 'startsWith']).optional().describe('keyword: how the message is compared (default contains).'),
    inactivity: z
      .object({ value: z.number().int(), unit: z.enum(['hours', 'days']) })
      .optional()
      .describe('inactivity: 1-36 hours or 1-30 days without a message.'),
    tag: z
      .union([z.object({ match: z.literal('any') }), z.object({ match: z.literal('specific'), tagId: z.string().min(1) })])
      .optional()
      .describe('tagAdded / tagRemoved: any tag, or one tag id from list_tags.'),
  })
  .describe('The trigger. Written into the flow\'s trigger step; the rest of that step stays as it is.');

const flowNodes = z
  .array(z.record(z.string(), z.unknown()))
  .describe('Every step: {id, type, position?, data:{...parameters}} as get_flow returns them. Steps you leave out are removed; a step with no position is placed under the step that leads to it.');
const flowEdges = z
  .array(z.record(z.string(), z.unknown()))
  .describe('Every connection: {source, target, sourceHandle?}. sourceHandle names the exit (a button id, "yes"/"no", "timeout"...); leave it out for the plain exit.');
const stepUpdates = z
  .array(
    z.object({
      stepId: z.string().min(1).describe('The step\'s id (get_flow).'),
      set: z.record(z.string(), z.unknown()).optional().describe('Parameters to set in the step\'s data; null removes one.'),
      unset: z.array(z.string()).optional().describe('Parameter names to remove.'),
    }),
  )
  .describe('Changes to existing steps\' parameters, merged into each step\'s data. Cannot add, remove or reconnect steps (send nodes + edges for that).');

const flowTools: ToolDefinition[] = [
  {
    name: 'list_flows',
    title: 'List flows',
    description:
      'List the organization\'s flows (chat bots): id, name, on/off, trigger, number of steps, total runs and the current revision. Start here to find a flow; get_flow reads one in full.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/flows' }),
  },
  {
    name: 'get_flow',
    title: 'Read a flow',
    description:
      'Read one flow in full: its trigger, every step (nodes) with its parameters, every connection (edges), whether it is ON, how many customers are in the middle of it right now (activeSessions), what uses it (usedBy), and its revision. Every change needs the revision from here. describe_flow_steps explains the step types and their parameters.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({ flowId }),
    call: (input) => ({ method: 'GET', path: `/flows/${path(input.flowId)}` }),
  },
  {
    name: 'describe_flow_steps',
    title: 'Describe flow triggers and steps',
    description:
      'The catalog of what a flow can contain: every trigger type and step type, the parameters each one takes (names exactly as stored in a step\'s data), its exits (the sourceHandle values a connection may use), the rules the server checks, and which ones this organization can use. Read it before building or changing steps.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/flows/catalog' }),
  },
  {
    name: 'validate_flow',
    title: 'Check a flow without saving',
    description:
      'Dry run: runs the same checks a save does and saves nothing. With flowId it checks that flow with the given changes applied (same fields as update_flow); without flowId it checks a new flow (trigger + nodes + edges). Returns valid, errors (each with stepId, code and message; any error blocks a save or turning the flow on) and warnings (for example a trigger that overlaps another active flow).',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      flowId: flowId.optional(),
      name: z.string().min(1).max(120).optional(),
      trigger: flowTrigger.optional(),
      stepUpdates: stepUpdates.optional(),
      nodes: flowNodes.optional(),
      edges: flowEdges.optional(),
    }),
    call: (input) => ({ method: 'POST', path: '/flows/validate', body: body(input) }),
  },
  {
    name: 'create_flow',
    title: 'Create a flow',
    description:
      'Create a new flow. It is always created OFF; set_flow_active turns it on. Give a trigger and the steps (nodes) and connections (edges); the trigger step is added for you when nodes has none. The server validates it like the flow builder does and refuses it with the full list of problems. Template steps get the template\'s name, body and buttons filled in from templateId.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      description: z.string().max(1000).optional(),
      trigger: flowTrigger.optional(),
      nodes: flowNodes.optional(),
      edges: flowEdges.optional(),
    }),
    call: (input) => ({ method: 'POST', path: '/flows', body: body(input) }),
  },
  {
    name: 'duplicate_flow',
    title: 'Duplicate a flow (off)',
    description:
      'Copy a flow as a new flow that is OFF (default name "Copy of <name>"). The safe way to change a live flow: duplicate it, edit the copy with update_flow, then set_flow_active on the copy with replaceFlowId = the original, which turns the copy on and the original off in one step. Not for a flow that live chat, a pending campaign or another active flow starts by its id (get_flow usedBy): those would stay on the original, so the swap is refused. Problems that would keep the copy from turning on come back as warnings.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({ flowId, name: z.string().min(1).max(120).optional() }),
    call: (input) => ({ method: 'POST', path: `/flows/${path(input.flowId)}/duplicate`, body: input.name === undefined ? {} : { name: input.name } }),
  },
  {
    name: 'update_flow',
    title: 'Edit a flow',
    description:
      'Change a flow: its name, description, trigger, step parameters (stepUpdates), or the whole step graph (nodes + edges together, for adding, removing or reconnecting steps). revision (from get_flow) is required: if someone changed the flow since, the call fails and you read it again. The result is validated like a save in the flow builder; nothing is saved when there is an error. The previous version is kept (list_flow_versions / restore_flow_version). IMPORTANT: if the flow is ON, a change to its steps or trigger applies to live customers at once, so the server refuses it until you repeat the call with allowLiveEdit: true. Tell your user that the flow is live before doing so, or take the safer path: duplicate_flow, edit the copy, set_flow_active with replaceFlowId (the refusal says when a copy cannot replace the flow). Problems the flow already had before your change come back as warnings and do not block it.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      flowId,
      revision: z.string().min(1).describe('The revision get_flow (or your last change) returned.'),
      name: z.string().min(1).max(120).optional(),
      description: z.string().max(1000).optional(),
      trigger: flowTrigger.optional(),
      stepUpdates: stepUpdates.optional(),
      nodes: flowNodes.optional(),
      edges: flowEdges.optional(),
      allowLiveEdit: z
        .boolean()
        .optional()
        .describe('Only after telling your user: lets the change apply to a flow that is ON.'),
    }),
    call: (input) => {
      const { flowId: id, ...rest } = input;
      return { method: 'PATCH', path: `/flows/${path(id)}`, body: body(rest) };
    },
  },
  {
    name: 'set_flow_active',
    title: 'Turn a flow on or off',
    description:
      'Turn a flow ON (it starts answering customers on its trigger) or OFF (it stops, and customers in the middle of it are let go). Turning on validates the flow first and refuses it when it has errors. replaceFlowId (with active: true) turns that other flow off in the same step: use it to swap an edited copy in for its original. The answer lists warnings, such as another active flow with the same trigger, or what still points at a flow you turned off.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      flowId,
      active: z.boolean(),
      replaceFlowId: z.string().min(1).optional().describe('With active: true, the flow to turn off at the same time (usually the original of a copy).'),
    }),
    call: (input) => {
      const { flowId: id, ...rest } = input;
      return { method: 'POST', path: `/flows/${path(id)}/active`, body: body(rest) };
    },
  },
  {
    name: 'list_flow_versions',
    title: 'List a flow\'s versions',
    description:
      'The kept earlier versions of a flow, newest first (up to 50): when, who replaced it (a user in the flow builder or an API key) and why (update, restore, delete). Works for a deleted flow too.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({ flowId, limit: z.number().int().min(1).max(50).optional() }),
    call: (input) => ({ method: 'GET', path: `/flows/${path(input.flowId)}/versions${query({ limit: input.limit })}` }),
  },
  {
    name: 'restore_flow_version',
    title: 'Restore a flow version',
    description:
      'Put a kept version back. For an existing flow this is a save like update_flow: revision is required, the current state is kept as a version first, and if the flow is ON the server needs allowLiveEdit: true (tell your user first). A deleted flow comes back as a new flow that is OFF.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      flowId,
      versionId: z.string().min(1).describe('Version id from list_flow_versions.'),
      revision: z.string().min(1).optional().describe('Required when the flow still exists.'),
      allowLiveEdit: z.boolean().optional(),
    }),
    call: (input) => {
      const { flowId: id, versionId, ...rest } = input;
      return { method: 'POST', path: `/flows/${path(id)}/versions/${path(versionId)}/restore`, body: body(rest) };
    },
  },
  {
    name: 'delete_flow',
    title: 'Delete a flow',
    description:
      'Delete a flow that is OFF. Refused while another active flow hands customers to it, a pending campaign runs it, or the website live chat starts it. Its last state is kept: restore_flow_version can bring it back (as a new flow, off). Prefer set_flow_active with active: false when unsure.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({ flowId }),
    call: (input) => ({ method: 'DELETE', path: `/flows/${path(input.flowId)}` }),
  },
  {
    name: 'list_flow_runs',
    title: 'List a flow\'s runs',
    description:
      'Recent runs of a flow, newest first: when, status (running, completed, error, timeout), what started it, the contact, and the error if any. Use it to check that a flow works; get_flow_run shows one run step by step.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      flowId,
      status: z.enum(['running', 'completed', 'error', 'timeout']).optional(),
      source: z.string().optional().describe('What started the run: keyword, campaign, manual, api, runFlow, inactivity...'),
      page: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    call: (input) => {
      const { flowId: id, ...rest } = input;
      return { method: 'GET', path: `/flows/${path(id)}/runs${query(rest)}` };
    },
  },
  {
    name: 'get_flow_run',
    title: 'Read one run',
    description: 'One run of a flow, step by step: each step\'s status, what it did (output), the exit it took and any error.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({ flowId, runId: z.string().min(1).describe('Run id from list_flow_runs.') }),
    call: (input) => ({ method: 'GET', path: `/flows/${path(input.flowId)}/runs/${path(input.runId)}` }),
  },
];

export const tools: ToolDefinition[] = [
  // ----------------------------------------------------------------- reads
  {
    name: 'get_organization',
    title: 'Get the connected organization',
    description:
      'Verify the API key and return the connected SmartSend organization (id, name, and whether a WhatsApp number is connected). Start here to confirm which workspace you are operating on.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/validate' }),
  },
  {
    name: 'list_tags',
    title: 'List tags',
    description:
      'List the organization\'s conversation tags (id + name). Tag ids are what add_tag and remove_tag expect, and what search_customers filters by.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/rpc/tags' }),
  },
  {
    name: 'list_lists',
    title: 'List recipient lists',
    description:
      'List the organization\'s recipient lists (id + name). List ids are what the list tools and search_customers expect.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/rpc/lists' }),
  },
  {
    name: 'list_bots',
    title: 'List bots',
    description: 'List the organization\'s chat bots (flows) by id + name. Bot ids are what send_flow expects; list_flows also shows on/off, trigger and revision.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/rpc/bots' }),
  },
  {
    name: 'list_templates',
    title: 'List WhatsApp templates',
    description:
      'List the organization\'s approved WhatsApp templates. The returned names are what send_template and schedule_template expect; call get_template_params to see which parameters a template needs.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/rpc/templates' }),
  },
  {
    name: 'get_template_params',
    title: 'Get a template\'s parameters',
    description:
      'Describe the dynamic parameters a WhatsApp template needs (body placeholders, header media, URL button variables) before sending it with send_template or schedule_template.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      templateName: z.string().min(1).describe('Template name from list_templates.'),
      languageCode: z.string().optional().describe('Defaults to the template\'s own language.'),
    }),
    call: (input) => ({ method: 'GET', path: `/rpc/template-params${query(input)}` }),
  },
  {
    name: 'create_template',
    title: 'Submit a WhatsApp template for approval',
    description:
      'Create a new WhatsApp message template and submit it to Meta for review. The template is NOT usable right away: it starts as PENDING and Meta usually approves or rejects it within minutes (sometimes up to 24h) - follow it with get_template_status, then send it with send_template once APPROVED. Body placeholders are numbered {{1}}, {{2}}, ... and each needs a sample value in `variables`. Show the user the final text and get their OK before calling: a rejected name cannot be reused for a while.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      name: z
        .string()
        .regex(/^[a-z0-9_]{1,512}$/)
        .describe('Unique template id sent to Meta: lowercase English letters, digits and underscores only, e.g. "order_ready_reminder". Use `nickname` for a Hebrew display name.'),
      category: z
        .enum(['MARKETING', 'UTILITY'])
        .describe('UTILITY for transactional updates the customer expects (order, appointment, account); MARKETING for promotions, offers and announcements. Meta re-categorizes templates that pick the wrong one.'),
      language: z
        .string()
        .min(2)
        .default('he')
        .describe('Template language code: "he" (default), "en_US", "ar", "ru", ...'),
      body: z
        .string()
        .min(1)
        .max(1024)
        .describe('Message text, up to 1024 characters. WhatsApp formatting works (*bold*, _italic_). Placeholders {{1}}, {{2}}, ... are filled per recipient at send time; do not start or end the body with a placeholder.'),
      variables: z
        .array(
          z.object({
            example: z.string().min(1).describe('Realistic sample value Meta reviews, e.g. "דנה".'),
            name: z
              .string()
              .regex(/^[0-9A-Za-z\u0590-\u05FF _-]{1,60}$/)
              .optional()
              .describe('Friendly name shown in SmartSend instead of the number, e.g. "שם פרטי".'),
          }),
        )
        .optional()
        .describe('One entry per body placeholder, in order ({{1}} first).'),
      header: z
        .discriminatedUnion('type', [
          z.object({
            type: z.literal('text'),
            text: z.string().min(1).max(60).describe('Up to 60 characters; at most one placeholder {{1}}.'),
            example: z.string().optional().describe('Sample value for {{1}} when the header uses it.'),
          }),
          z.object({
            type: z.enum(['image', 'video', 'document']),
            mediaUrl: z
              .string()
              .url()
              .describe('Public URL of a sample file Meta reviews (JPG/PNG image, MP4 video, PDF document). Also becomes the default header media when sending.'),
          }),
        ])
        .optional(),
      footer: z.string().max(60).optional().describe('Small grey line under the body, up to 60 characters, no placeholders.'),
      buttons: z
        .array(templateButton)
        .max(10)
        .optional()
        .describe('Up to 10 buttons: quick replies, links (max 2) and one phone call button.'),
      nickname: z.string().max(100).optional().describe('Display name inside SmartSend (Hebrew is fine).'),
    }),
    call: (input) => {
      const variables = (input.variables as { example: string; name?: string }[] | undefined) ?? [];
      const names = variables.map((v) => v.name);
      const header = input.header as { type: string; mediaUrl?: string } | undefined;
      return {
        method: 'POST',
        path: '/templates/create',
        body: body({
          name: input.name,
          category: input.category,
          language: input.language,
          components: buildTemplateComponents(input),
          nickname: input.nickname,
          headerMediaUrl: header?.mediaUrl,
          parameterNames: names.length > 0 && names.every((n) => n !== undefined) ? names : undefined,
          createdByName: 'MCP',
        }),
      };
    },
  },
  {
    name: 'get_template_status',
    title: 'Check a template\'s review status',
    description:
      'Look up the Meta review status of templates with this name: PENDING, APPROVED, REJECTED (with Meta\'s reason when given), PAUSED or DISABLED. Use after create_template; list_templates only shows approved ones.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      name: z.string().min(1).describe('The template name passed to create_template.'),
    }),
    call: (input) => ({ method: 'GET', path: `/templates/status${query(input)}` }),
  },
  {
    name: 'get_bot_template_params',
    title: 'Get a bot\'s template parameters',
    description:
      'Describe the template parameters a bot\'s opening step needs, if any, before triggering it with send_flow.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      botId: z.string().min(1).describe('Bot id from list_bots.'),
    }),
    call: (input) => ({ method: 'GET', path: `/rpc/bot-template-params${query(input)}` }),
  },
  {
    name: 'list_custom_fields',
    title: 'List custom fields',
    description:
      'List the organization\'s custom contact fields (id + name). Optionally scope to one recipient list. Field ids/names are what set_custom_fields expects.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      listId: z.string().optional().describe('Only fields of this recipient list.'),
    }),
    call: (input) => ({ method: 'GET', path: `/rpc/custom-fields${query(input)}` }),
  },
  {
    name: 'list_users',
    title: 'List agents',
    description:
      'List the organization\'s agents/users (id + name). User ids are what assign_conversation and send_push expect.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({}),
    call: () => ({ method: 'GET', path: '/rpc/users' }),
  },
  {
    name: 'get_customer_by_phone',
    title: 'Get a customer by phone',
    description:
      'Look up a single customer/conversation by phone number, including tags, lists, custom fields and conversation state.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      phone: phone.describe('Phone to look up, international format, e.g. 972501234567.'),
    }),
    call: (input) => ({
      method: 'GET',
      path: `/customers/get-by-phone${query({ phoneNumber: input.phone })}`,
    }),
  },
  {
    name: 'search_customers',
    title: 'Search customers',
    description:
      'Search the organization\'s customers/conversations. Filter by free text (name or phone), tags, lists, open/flagged/unread state, assignee, platform, activity dates, or a custom field value. Returns a page of customers; use limit/offset to page.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      q: z.string().optional().describe('Free text: customer name or phone fragment.'),
      tagIds: z.array(z.string()).optional().describe('Only customers having ALL of these tag ids.'),
      listIds: z.array(z.string()).optional().describe('Only members of these recipient lists.'),
      platform: z.enum(['whatsapp', 'messenger', 'instagram']).optional(),
      isOpen: z.boolean().optional().describe('true = conversation currently open.'),
      isPinned: z.boolean().optional(),
      isFlagged: z.boolean().optional(),
      flagColor: z.enum(['red', 'orange', 'green']).optional(),
      hasUnread: z.boolean().optional(),
      assignedUserId: z.string().optional().describe('Only conversations assigned to this agent.'),
      unassignedOnly: z.boolean().optional(),
      hasVisibleMessage: z.boolean().optional().describe('true = conversations that have at least one visible message.'),
      lastClientMessageAfter: z.string().optional().describe('ISO date, e.g. 2026-10-01.'),
      lastClientMessageBefore: z.string().optional().describe('ISO date.'),
      lastActivityAfter: z.string().optional().describe('ISO date.'),
      lastActivityBefore: z.string().optional().describe('ISO date.'),
      createdAfter: z.string().optional().describe('ISO date.'),
      createdBefore: z.string().optional().describe('ISO date.'),
      customFieldName: z.string().optional().describe('Filter by this custom field (use with customFieldValue).'),
      customFieldValue: z.string().optional(),
      sortBy: z.enum(['lastActivity', 'lastClientMessage', 'created']).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('How many to return (default 100).'),
      offset: z.number().int().min(0).optional().describe('Skip this many, for paging.'),
    }),
    call: (input) => ({ method: 'GET', path: `/customers/search${query(input)}` }),
  },
  {
    name: 'list_messages',
    title: 'Read conversation messages',
    description:
      'Read a customer\'s WhatsApp chat history by phone. Returns the most recent messages in chronological order, each marked inbound (from the customer) or outbound (sent by an agent, a bot or the API), with text, media references and timestamps. When hasMore is true, pass the returned nextBefore as "before" to page further back. Returns found:false when the phone has no conversation.',
    readOnly: true,
    destructive: false,
    inputSchema: z.object({
      phone,
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('How many recent messages to return (default 50).'),
      before: z
        .string()
        .optional()
        .describe('ISO datetime; only messages strictly older than this. Use nextBefore from the previous page.'),
    }),
    call: (input) => ({ method: 'GET', path: `/messages/list${query(input)}` }),
  },

  // ------------------------------------------------------------- messaging
  {
    name: 'send_text',
    title: 'Send a text message',
    description:
      'Send a free-text WhatsApp message to a customer IMMEDIATELY. This reaches a real person\'s phone. WhatsApp only delivers free text inside an open 24-hour service window; outside it, use send_template instead.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      phone,
      message: z.string().min(1).describe('The message text to send.'),
      avoidBlacklist: z.boolean().optional().describe('Skip silently if the phone is blacklisted.'),
    }),
    call: (input) => ({ method: 'POST', path: '/messages/send-text', body: body(input) }),
  },
  {
    name: 'send_template',
    title: 'Send a template message',
    description:
      'Send an approved WhatsApp template to a customer IMMEDIATELY. This reaches a real person\'s phone. Use list_templates for names and get_template_params for the parameters the template needs.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      phone,
      templateName: z.string().min(1).describe('Template name from list_templates.'),
      languageCode: z.string().optional().describe('Defaults to the template\'s own language.'),
      parameters: z
        .array(z.string())
        .optional()
        .describe('Body placeholder values, in order ({{1}}, {{2}}, ...).'),
      headerMediaUrl: z
        .string()
        .optional()
        .describe('Public URL for the header image/video/document, when the template has a media header.'),
      urlButtonParams: z
        .array(z.string())
        .optional()
        .describe('Values for dynamic URL buttons, in button order.'),
      avoidBlacklist: z.boolean().optional().describe('Skip silently if the phone is blacklisted.'),
    }),
    call: (input) => ({ method: 'POST', path: '/messages/send-template', body: body(input) }),
  },
  {
    name: 'schedule_template',
    title: 'Schedule a template message',
    description:
      'Schedule an approved WhatsApp template for a future time. Accepts "dd/mm/yyyy HH:mm" interpreted as Israel wall time (DST-aware), or ISO 8601 with an explicit timezone. The message shows as scheduled in the SmartSend chat and can be cancelled with clear_scheduled before it fires.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      templateName: z.string().min(1).describe('Template name from list_templates.'),
      scheduledFor: z
        .string()
        .min(1)
        .describe('"dd/mm/yyyy HH:mm" (Israel time), e.g. "10/09/2026 14:30", or ISO 8601 with timezone. Must be in the future.'),
      languageCode: z.string().optional(),
      parameters: z.array(z.string()).optional().describe('Body placeholder values, in order.'),
      headerMediaUrl: z.string().optional().describe('Public URL for a media header.'),
      urlButtonParams: z.array(z.string()).optional(),
      cancelIfReplied: z
        .boolean()
        .optional()
        .describe('Auto-cancel if the customer replies before the send time.'),
      avoidBlacklist: z.boolean().optional(),
    }),
    call: (input) => ({ method: 'POST', path: '/messages/schedule-template', body: body(input) }),
  },
  {
    name: 'clear_scheduled',
    title: 'Clear scheduled messages',
    description:
      'Cancel every pending API-scheduled message for this phone (messages scheduled by agents in the chat are never touched). Returns how many were cleared; an unknown phone clears 0.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({ phone }),
    call: (input) => ({ method: 'POST', path: '/messages/clear-scheduled', body: body(input) }),
  },
  {
    name: 'send_flow',
    title: 'Trigger a bot flow',
    description:
      'Start a chat bot flow for a customer IMMEDIATELY - the bot\'s opening message reaches a real person\'s phone. Use list_bots for ids; if the bot opens with a template that needs parameters, get_bot_template_params describes them.',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      phone,
      botId: z.string().min(1).describe('Bot id from list_bots.'),
      buttonText: z
        .string()
        .optional()
        .describe('Simulated button/quick-reply text, for bots that branch on it.'),
      templateParams: z
        .record(z.string(), z.array(z.string()))
        .optional()
        .describe('Template parameter values for the bot\'s opening template, keyed as returned by get_bot_template_params.'),
      avoidBlacklist: z.boolean().optional(),
    }),
    call: (input) => ({ method: 'POST', path: '/flows/send', body: body(input) }),
  },
  {
    name: 'send_push',
    title: 'Send a push notification to agents',
    description:
      'Send a push notification to the organization\'s own agents in the SmartSend app (never to customers). Target one agent (recipientType "user" + userId), everyone ("organization"), or whoever a conversation belongs to ("phone" + phone).',
    readOnly: false,
    destructive: true,
    inputSchema: z.object({
      recipientType: z.enum(['user', 'organization', 'phone']),
      userId: z.string().optional().describe('Required when recipientType is "user"; id from list_users.'),
      phone: z.string().optional().describe('Required when recipientType is "phone".'),
      title: z.string().min(1),
      body: z.string().min(1),
      sound: z.enum(['default', 'cash']).optional(),
      respectPreferences: z
        .boolean()
        .optional()
        .describe('Honor each agent\'s notification preferences (default true).'),
    }),
    call: (input) => ({ method: 'POST', path: '/notifications/push', body: body(input) }),
  },

  // ---------------------------------------------------------- conversation
  {
    name: 'resolve_conversation',
    title: 'Find or create a conversation',
    description:
      'Find the conversation for a phone number, creating it if it does not exist yet. Returns the conversation and whether it was just created.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({ phone }),
    call: (input) => ({ method: 'POST', path: '/conversations/resolve', body: body(input) }),
  },
  {
    name: 'add_tag',
    title: 'Add a tag',
    description: 'Add a tag to a customer\'s conversation. Tag ids come from list_tags.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      tagId: z.string().min(1).describe('Tag id from list_tags.'),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/tags/add', body: body(input) }),
  },
  {
    name: 'remove_tag',
    title: 'Remove a tag',
    description: 'Remove one tag from a customer\'s conversation.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      tagId: z.string().min(1).describe('Tag id from list_tags.'),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/tags/remove', body: body(input) }),
  },
  {
    name: 'clear_tags',
    title: 'Clear all tags',
    description: 'Remove ALL tags from a customer\'s conversation.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({ phone }),
    call: (input) => ({ method: 'POST', path: '/conversations/tags/clear', body: body(input) }),
  },
  {
    name: 'set_flag',
    title: 'Flag a conversation',
    description: 'Set or clear the colored flag on a customer\'s conversation ("none" clears it).',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      color: z.enum(['red', 'orange', 'green', 'none']),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/flag', body: body(input) }),
  },
  {
    name: 'set_display_name',
    title: 'Set a display name',
    description: 'Set the customer\'s display name in SmartSend (null clears it back to the WhatsApp profile name).',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      displayName: z.string().nullable().describe('The new name, or null to clear.'),
    }),
    call: (input) => ({
      method: 'POST',
      path: '/conversations/display-name',
      // displayName: null is meaningful (clear), so keep it in the body.
      body: { phone: input.phone, displayName: input.displayName ?? null },
    }),
  },
  {
    name: 'assign_conversation',
    title: 'Assign a conversation',
    description:
      'Assign a customer\'s conversation to an agent. User ids come from list_users. By default the agent is added to the existing assignees; replaceExisting replaces them.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      userId: z.string().min(1).describe('Agent id from list_users.'),
      replaceExisting: z.boolean().optional().describe('Replace current assignees instead of adding.'),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/assign', body: body(input) }),
  },
  {
    name: 'add_note',
    title: 'Add an internal note',
    description:
      'Add an internal note to a customer\'s conversation. Notes are visible to agents only - the customer never sees them.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      content: z.string().min(1),
      agentName: z.string().optional().describe('Shown as the note\'s author.'),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/notes', body: body(input) }),
  },
  {
    name: 'set_custom_fields',
    title: 'Set custom fields',
    description:
      'Set one or more custom field values on a customer. Identify each field by fieldId or fieldName (see list_custom_fields); a null value clears the field.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      fields: z
        .array(
          z.object({
            fieldId: z.string().optional(),
            fieldName: z.string().optional(),
            value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
          }),
        )
        .min(1)
        .describe('Each entry needs fieldId or fieldName, plus the value (null clears).'),
    }),
    call: (input) => ({ method: 'POST', path: '/conversations/set-custom-fields', body: body(input) }),
  },

  // ------------------------------------------------------------------ lists
  {
    name: 'create_list',
    title: 'Create a recipient list',
    description:
      'Create a recipient list (campaign audience). If a list with this name already exists it is returned instead of duplicated.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      tagIds: z.array(z.string()).optional().describe('Auto-fill the list from these tags.'),
    }),
    call: (input) => ({ method: 'POST', path: '/lists/create', body: body(input) }),
  },
  {
    name: 'add_list_recipient',
    title: 'Add a recipient to a list',
    description:
      'Add a phone number to a recipient list, optionally with a name and custom field values. List ids come from list_lists or create_list.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      listId: z.string().min(1).describe('List id from list_lists.'),
      phone,
      name: z.string().optional().describe('Recipient display name.'),
      customFields: z
        .record(z.string(), z.string())
        .optional()
        .describe('Custom field values for this recipient, keyed by field name.'),
    }),
    call: (input) => ({ method: 'POST', path: '/lists/add-recipient', body: body(input) }),
  },
  {
    name: 'remove_list_recipient',
    title: 'Remove a recipient from a list',
    description: 'Remove a phone number from a recipient list.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      listId: z.string().min(1).describe('List id from list_lists.'),
      phone,
    }),
    call: (input) => ({ method: 'POST', path: '/lists/remove-recipient', body: body(input) }),
  },

  // -------------------------------------------------------------- blacklist
  {
    name: 'add_to_blacklist',
    title: 'Blacklist a phone',
    description:
      'Add a phone number to the organization\'s blacklist. Sends that opt into avoidBlacklist will skip it from now on.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({
      phone,
      reason: z.string().optional(),
    }),
    call: (input) => ({ method: 'POST', path: '/blacklist/add', body: body(input) }),
  },
  {
    name: 'remove_from_blacklist',
    title: 'Remove a phone from the blacklist',
    description: 'Remove a phone number from the organization\'s blacklist.',
    readOnly: false,
    destructive: false,
    inputSchema: z.object({ phone }),
    call: (input) => ({ method: 'POST', path: '/blacklist/remove', body: body(input) }),
  },
  // ------------------------------------------------------------------ flows
  ...flowTools,
];
