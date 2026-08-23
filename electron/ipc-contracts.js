const { z } = require('zod');

const dialogFilterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  extensions: z.array(z.string().trim().min(1).max(16).regex(/^[a-z0-9*]+$/i)).min(1).max(20),
}).strict();

const openDialogSchema = z.object({
  title: z.string().max(120).optional(),
  defaultPath: z.string().max(4096).optional(),
  buttonLabel: z.string().max(64).optional(),
  filters: z.array(dialogFilterSchema).max(32).optional(),
  properties: z.array(z.enum([
    'openFile',
    'openDirectory',
    'multiSelections',
    'showHiddenFiles',
    'createDirectory',
    'promptToCreate',
    'noResolveAliases',
    'treatPackageAsDirectory',
    'dontAddToRecent',
  ])).max(10).optional(),
}).strict().default({});

const saveDialogSchema = z.object({
  title: z.string().max(120).optional(),
  defaultPath: z.string().max(4096).optional(),
  buttonLabel: z.string().max(64).optional(),
  filters: z.array(dialogFilterSchema).max(32).optional(),
  showsTagField: z.boolean().optional(),
  properties: z.array(z.enum([
    'showHiddenFiles',
    'createDirectory',
    'treatPackageAsDirectory',
    'showOverwriteConfirmation',
    'dontAddToRecent',
  ])).max(8).optional(),
}).strict().default({});

const slugSchema = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}_-]+$/u);
const petStateSchema = z.enum([
  'idle',
  'listening',
  'thinking',
  'speaking',
  'happy',
  'sad',
  'worried',
  'moved',
  'shy',
  'coquettish',
  'angry',
  'sleeping',
  'calling',
  'offline',
]);

const schemas = {
  'dialog:openFile': openDialogSchema,
  'dialog:saveFile': saveDialogSchema,
  'app:setAutoStart': z.boolean(),
  'app:notify': z.object({
    title: z.string().max(80).optional(),
    body: z.string().max(500).default(''),
    icon: z.string().max(2_000_000).regex(/^data:image\/(?:png|jpeg|jpg|webp);base64,/i).optional(),
    silent: z.boolean().default(false),
  }).strict(),
  'pet:setState': petStateSchema,
  'pet:moveBy': z.object({
    dx: z.number().finite().min(-2000).max(2000),
    dy: z.number().finite().min(-2000).max(2000),
  }).strict(),
  'call:open': slugSchema.default('guabao'),
};

function validateIpcPayload(channel, payload) {
  const schema = schemas[channel];
  if (!schema) return payload;
  const result = schema.safeParse(payload);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const location = issue?.path?.length ? issue.path.join('.') : 'payload';
  const error = new Error(`IPC_INVALID_ARGUMENT ${channel} ${location}: ${issue?.message || 'invalid payload'}`);
  error.code = 'IPC_INVALID_ARGUMENT';
  throw error;
}

function createValidatedIpcHandler({ channel, handler, mapArgs = args => args[0], assertTrusted = () => true }) {
  if (typeof handler !== 'function') throw new Error(`IPC handler missing for ${channel}`);
  return async (event, ...args) => {
    assertTrusted(event, channel);
    const payload = validateIpcPayload(channel, mapArgs(args));
    return handler(event, payload);
  };
}

module.exports = {
  schemas,
  validateIpcPayload,
  createValidatedIpcHandler,
};
