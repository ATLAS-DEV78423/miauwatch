import type { ProviderSetting } from '@miauwatch/service-contracts';

import type { SourcesConfigService } from '../config/config.service';
import type { ProviderRow, Store } from '../db/store';
import type { HttpClient } from '../http/http-client';
import { languageCode, languageCodes } from '../util/language';
import type { DefinitionStore } from './cardigann/definition-store';
import { CardigannProvider, settingsOf } from './cardigann/engine';
import { installScript, type ScriptDefinition, ScriptProvider } from './script/script';
import { options, scriptSettings } from './script/session';
import { normalizeManifestUrl, StremioProvider, stremioSettings } from './stremio/stremio';
import { TorznabProvider, torznabSettings } from './torznab/torznab';
import type { Provider } from './types';

export interface ProviderDefinition {
  targetLanguages?: string[];
  cardigann?: string;
  script?: ScriptDefinition;
  /** Key of the definition source the Cardigann definition came from; legacy rows have none. */
  source?: string;
  baseUrl?: string;
  defaults?: { dailyBudget?: number | null; perMinute?: number };
  settings?: Record<string, string | boolean>;
}
export const MASK = '••••';
const budgetSettings: ProviderSetting[] = [
  { name: 'dailyBudget', type: 'text', label: 'Daily request budget (blank for default)' },
  { name: 'perMinute', type: 'text', label: 'Requests per minute (blank for default)' },
];
/** For providers whose results can be direct http links. */
const httpSettings: ProviderSetting[] = [
  {
    name: 'connections',
    type: 'select',
    label: 'Parallel connections per http download (1 for hosts that revoke parallel reads)',
    options: { '1': '1', '2': '2', '3': '3' },
  },
];
export class Registry {
  private built = new Map<string, { key: string; provider: Provider }>();
  constructor(
    readonly store: Store,
    private config: SourcesConfigService,
    private http: HttpClient,
    readonly definitions: DefinitionStore
  ) {}
  /** Hosts Stremio addons may be reached on inside the LAN (`SOURCES_TRUSTED_HOSTS`). */
  trustedHosts(): string[] {
    return this.config
      .value('SOURCES_TRUSTED_HOSTS')
      .split(/[\s,;]+/)
      .map(host => host.trim().toLowerCase())
      .filter(Boolean);
  }
  definition(row: ProviderRow): ProviderDefinition {
    return JSON.parse(row.definition) as ProviderDefinition;
  }
  /** Manifest defaults overlaid with what the admin configured. */
  settings(row: ProviderRow): Record<string, string | boolean> | null {
    const saved = this.store.settings(row);
    return saved === null ? null : { ...this.definition(row).settings, ...saved };
  }
  settingsSchema(row: ProviderRow): ProviderSetting[] {
    const definition = this.definition(row);
    const schema = [...budgetSettings];
    const settings = this.settings(row);
    const automatic = this.automaticLanguages(definition, settings && this.base(row, settings));
    schema.push({
      name: 'targetLanguages',
      type: 'text',
      label: 'Target languages (ISO codes, comma-separated, * for any)',
      default: automatic.join(',') || '*',
    });
    if (row.kind === 'script') schema.push(...scriptSettings);
    if (row.kind === 'script' || row.kind === 'stremio') schema.push(...httpSettings);
    if (row.kind === 'torznab') schema.push(...torznabSettings);
    if (row.kind === 'stremio') schema.push(...stremioSettings);
    if (row.kind === 'cardigann') {
      const cached = definition.cardigann
        ? this.definitions.cached(
            this.definitions.sourceKey(definition.cardigann, definition.source),
            definition.cardigann
          )
        : null;
      if (cached && !(cached instanceof Error)) schema.push(...settingsOf(cached));
    }
    for (const [name, value] of Object.entries(definition.settings ?? {}))
      if (!schema.some(s => s.name === name))
        schema.push({
          name,
          type:
            typeof value === 'boolean'
              ? 'checkbox'
              : /password|api_?key|token|secret/i.test(name)
                ? 'password'
                : 'text',
          label: name,
          default: value,
        });
    return schema;
  }
  /** The addon's manifest URL: the admin's (configured) one, else the repository's. */
  stremioUrl(row: ProviderRow, settings = this.settings(row)): string | null {
    const value = settings?.manifestUrl || this.definition(row).baseUrl;
    if (typeof value !== 'string' || !value) return null;
    try {
      return normalizeManifestUrl(value).href;
    } catch {
      return null;
    }
  }
  /** A definition that cannot run (unsupported feature, or malformed): hidden from admins. */
  unsupportedReason(row: ProviderRow): string | null {
    if (row.kind === 'stremio')
      return this.store.settings(row) === null || this.stremioUrl(row)
        ? null
        : 'The addon URL is missing or invalid';
    if (row.kind !== 'cardigann') return null;
    const definition = this.definition(row);
    const cached = definition.cardigann
      ? this.definitions.cached(
          this.definitions.sourceKey(definition.cardigann, definition.source),
          definition.cardigann
        )
      : null;
    return cached instanceof Error ? cached.message : null;
  }
  private base(row: ProviderRow, settings: Record<string, string | boolean>): Provider | null {
    const definition = this.definition(row);
    // Ranking overrides and download limits do not change provider credentials, capabilities or
    // cached manifests.
    settings = { ...settings };
    delete settings.targetLanguages;
    delete settings.connections;
    if (row.kind === 'script' && definition.script)
      return new ScriptProvider(row.id, row.name, this.store, definition.script, options(settings));
    const key = JSON.stringify([row.version, definition, settings]);
    const hit = this.built.get(row.id);
    if (row.kind === 'cardigann') {
      const cached = definition.cardigann
        ? this.definitions.cached(
            this.definitions.sourceKey(definition.cardigann, definition.source),
            definition.cardigann
          )
        : null;
      if (!cached || cached instanceof Error) return null;
      const stamp = `${key}:${this.definitions.row(this.definitions.sourceKey(definition.cardigann!, definition.source), definition.cardigann!)?.fetched_at}`;
      if (hit?.key === stamp) return hit.provider;
      const provider = new CardigannProvider(row.id, row.name, cached, settings);
      this.built.set(row.id, { key: stamp, provider });
      return provider;
    }
    if (row.kind === 'torznab' && definition.baseUrl) {
      if (hit?.key === key) return hit.provider;
      const provider = new TorznabProvider(row.id, row.name, definition.baseUrl, settings);
      this.built.set(row.id, { key, provider });
      return provider;
    }
    if (row.kind === 'stremio') {
      const url = this.stremioUrl(row, settings);
      if (!url) return null;
      if (hit?.key === key) return hit.provider;
      const provider = new StremioProvider(row.id, row.name, url, Date.now, () =>
        this.trustedHosts()
      );
      this.built.set(row.id, { key, provider });
      return provider;
    }
    return null;
  }
  /** The languages a provider is for, unless the admin set them, as preference codes. */
  private automaticLanguages(definition: ProviderDefinition, base: Provider | null): string[] {
    return languageCodes(this.declaredLanguages(definition, base));
  }
  private declaredLanguages(definition: ProviderDefinition, base: Provider | null): string[] {
    if (definition.targetLanguages) return definition.targetLanguages;
    if (base instanceof TorznabProvider && definition.baseUrl) {
      // Only a positive Jackett language filter, never a negation or an OR with another filter.
      const path = new URL(definition.baseUrl).pathname.replace(/%3A/gi, ':');
      const match = /\/indexers\/lang:([a-z]{2,3})\/results\/torznab/i.exec(path);
      return match ? [match[1].toLowerCase()] : [];
    }
    if (base instanceof StremioProvider) return base.languages();
    if (base instanceof CardigannProvider) {
      const language = languageCode(base.language);
      return language ? [language] : [];
    }
    return [];
  }
  /** Runnable instance for a row regardless of its enabled flag, or null when unsupported. */
  instance(row: ProviderRow): Provider | null {
    const settings = this.settings(row);
    if (settings === null) return null;
    const base = this.base(row, settings);
    if (!base) return null;
    const budget = this.budget(row);
    const override = settings.targetLanguages;
    const definition = this.definition(row);
    const hintOnly = !override && !definition.targetLanguages && row.kind === 'cardigann';
    const targetLanguages =
      typeof override === 'string' && override
        ? override === '*'
          ? []
          : languageCodes(override.split(','))
        : this.automaticLanguages(definition, base);
    const connections = Number(settings.connections);
    return Object.assign(Object.create(base) as Provider, {
      ...(connections >= 1 && connections <= 3 ? { connections } : {}),
      targetLanguages: hintOnly ? [] : targetLanguages,
      languageHint: hintOnly ? targetLanguages[0] : undefined,
      id: row.id,
      name: row.name,
      rate: {
        ...base.rate,
        dailyBudget: budget.dailyBudget ?? base.rate.dailyBudget,
        perMinute: budget.perMinute ?? base.rate.perMinute,
      },
    });
  }
  /** What the admin or the definition source set for request limits; unset means the default. */
  budget(row: ProviderRow): { dailyBudget: number; perMinute: number | null } {
    const definition = this.definition(row);
    const settings = this.settings(row);
    return {
      dailyBudget:
        Number(settings?.dailyBudget) ||
        definition.defaults?.dailyBudget ||
        this.config.number('SOURCES_DEFAULT_DAILY_BUDGET'),
      perMinute: Number(settings?.perMinute) || definition.defaults?.perMinute || null,
    };
  }
  /** Fetches what a provider needs before it can run (definition, capabilities). */
  async prepare(row: ProviderRow, signal: AbortSignal): Promise<string | null> {
    const settings = this.settings(row);
    if (settings === null) return 'Provider settings are unreadable';
    const definition = this.definition(row);
    if (row.kind === 'script' && definition.script)
      return installScript(this.store, this.http, row, definition.script, signal);
    if (row.kind === 'cardigann' && definition.cardigann) {
      const result = await this.definitions.ensure(
        this.definitions.sourceKey(definition.cardigann, definition.source),
        definition.cardigann,
        signal
      );
      return result instanceof Error ? result.message : null;
    }
    if (row.kind === 'torznab') {
      const base = this.base(row, settings);
      if (base instanceof TorznabProvider) await base.prepare({ signal, http: this.http });
    }
    if (row.kind === 'stremio') {
      const base = this.base(row, settings);
      if (!base) return 'The addon URL is missing or invalid';
      if (base instanceof StremioProvider) await base.prepare({ signal, http: this.http });
    }
    return null;
  }
  async providers(): Promise<Provider[]> {
    const signal = AbortSignal.timeout(10_000);
    const rows = this.store.providers().filter(r => r.enabled);
    await Promise.all(rows.map(row => this.prepare(row, signal).catch(() => null)));
    return rows.flatMap(row => this.instance(row) ?? []);
  }
}
