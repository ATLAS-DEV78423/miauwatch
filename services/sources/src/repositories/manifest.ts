import { z } from 'zod';

import { PROWLARR_SOURCE_KEY } from '../providers/cardigann/sources';

const settingValue = z.union([z.string(), z.boolean()]);
const entry = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
    name: z.string().trim().min(1).max(100),
    version: z.string().min(1).max(50),
    kind: z.enum(['cardigann', 'torznab', 'stremio', 'http', 'script']),
    scriptUrl: z.string().max(2048).optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    supportedTypes: z.array(z.string().max(32)).max(12).optional(),
    targetLanguages: z
      .array(z.string().regex(/^[a-z]{2,3}$/))
      .max(100)
      .optional(),
    cardigann: z.string().optional(), // Definition id within its source
    source: z.string().trim().min(1).max(300).default(PROWLARR_SOURCE_KEY),
    baseUrl: z.string().url().optional(), // torznab/http; the manifest.json URL for stremio
    defaults: z
      .object({
        enabled: z.boolean().default(false),
        priority: z.number().int().min(1).max(999).default(100),
        dailyBudget: z.number().int().positive().nullable().default(null),
        perMinute: z.number().positive().optional(),
      })
      .default({ enabled: false, priority: 100, dailyBudget: null }),
    settings: z.record(z.string(), settingValue).optional(),
  })
  .superRefine((value, ctx) => {
    const required = {
      cardigann: value.cardigann,
      torznab: value.baseUrl,
      stremio: value.baseUrl,
      http: value.baseUrl,
      script: value.scriptUrl && value.sha256,
    }[value.kind];
    if (value.kind === 'script') {
      if (!required || value.settings)
        ctx.addIssue({
          code: 'custom',
          message: 'Scripts need scriptUrl and sha256. Configure settings locally.',
        });
      return;
    }
    if (!required)
      ctx.addIssue({
        code: 'custom',
        message: `${value.kind} providers need ${value.kind === 'cardigann' ? 'cardigann' : 'baseUrl'}`,
      });
  });

/** A script's absolute URL when it is a same-origin HTTPS `.js` file of its document, else null. */
export function sameOriginScript(scriptUrl: string, documentUrl: string): string | null {
  const script = URL.parse(scriptUrl, documentUrl);
  return script &&
    script.protocol === 'https:' &&
    script.origin === new URL(documentUrl).origin &&
    !script.username &&
    !script.password &&
    !script.hash &&
    script.pathname.endsWith('.js')
    ? script.href
    : null;
}

export const manifestSchema = z.array(entry).max(500);
export const manifestEntrySchema = entry;
export type ManifestEntry = z.infer<typeof entry>;

const nuvio = z.object({
  version: z.string().min(1).max(50),
  scrapers: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/),
        name: z.string().trim().min(1).max(100),
        filename: z.string().min(1).max(512),
        version: z.string().min(1).max(50).optional(),
        supportedTypes: z.array(z.string().max(32)).max(12),
        contentLanguage: z.array(z.string()).optional(),
      })
    )
    .min(1)
    .max(500),
});

export function parseRepository(json: unknown) {
  if (Array.isArray(json)) return manifestSchema.safeParse(json);
  const parsed = nuvio.safeParse(json);
  if (!parsed.success) return parsed;
  const data: ManifestEntry[] = parsed.data.scrapers.map(item => ({
    id: item.id,
    name: item.name,
    version: item.version ?? parsed.data.version,
    kind: 'script',
    scriptUrl: item.filename,
    supportedTypes: item.supportedTypes,
    targetLanguages: item.contentLanguage?.filter(l => /^[a-z]{2,3}$/.test(l)),
    source: 'nuvio',
    defaults: { enabled: false, priority: 100, dailyBudget: null },
  }));
  return { success: true as const, data };
}
