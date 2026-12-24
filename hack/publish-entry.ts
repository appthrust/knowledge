import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util'
import { YAML } from 'bun'
import { loadListing, type Listing, type MediaBlob, uploadMedia, validateListing } from './catalog-listing'

const catalogRepository = 'ghcr.io/appthrust/catalog'
const imageRepository = 'ghcr.io/appthrust/knowledge'
const candidatePattern = /^0\.4\.0-ink\.[1-9]\d*$/
// Promotion is an approval of this immutable index, not of future builds
// from the tag, a mutable image tag, or the newest candidate in a stream.
const promotion = {
  version: '0.4.0',
  source: '0.4.0-ink.1',
  digest: 'sha256:665d45cf3b00d2e21fc344489a5200d87ca3670b1616de1b3c9eebd2ba09abfe',
}

function standaloneStream(version: string): string | undefined {
  if (version === promotion.version) return `pinned-${version}`
  if (candidatePattern.test(version)) return `candidate-${version}`
}
const standaloneWebAI = 'platform.appthrust.io/standalone-web-ai-v1'
const projectPostgreSQL = 'platform.appthrust.io/project-postgresql-v1'
const sharedHTTP = 'platform.appthrust.io/shared-http-v1'
const digestPattern = /^sha256:[a-f0-9]{64}$/
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/
const exec = promisify(execFile)

export interface CatalogVersion {
  name: string
  images: Record<string, string>
  stream: string
  minPlatformVersion?: string
  default: boolean
  served?: boolean
}

export interface CatalogEntry {
  slug: string
  definitionYAML: string
  versions: CatalogVersion[]
  updatePolicy: { default: 'pinned' | 'follow'; allowed: Array<'pinned' | 'follow'> }
  display: { category?: string; icon?: string }
  listing?: Listing
  publishedAt: string | null
}

interface Definition {
  apiVersion: string
  kind: string
  metadata: { name: string; annotations?: Record<string, string> }
  spec: {
    display: { category: string; iconRef?: { name: string } }
    versions: CatalogVersion[]
    updatePolicy: CatalogEntry['updatePolicy']
  }
}

export function validateVersion(version: string): void {
  if (version.length > 63 || !versionPattern.test(version)) {
    throw new Error('version must be SemVer without a v prefix or build metadata (at most 63 characters)')
  }
  // The tag is the opt-in. Never let a mistyped ink tag or an unproven
  // stable release fall through to the ordinary default-changing path.
  if ((version.startsWith('0.4.') || /-ink(?:\.|$)/i.test(version)) && !standaloneStream(version)) {
    throw new Error('only the approved 0.4.0 promotion and 0.4.0-ink.N candidates are supported; other stable publication is blocked')
  }
}

export function validateRelease(version: string, digest: string): void {
  validateVersion(version)
  if (version === promotion.version && digest !== promotion.digest) {
    throw new Error('stable publication is blocked for any digest other than the accepted candidate')
  }
  if (!digestPattern.test(digest) || digest === `sha256:${'0'.repeat(64)}`) {
    throw new Error('digest must be a non-placeholder sha256 image index digest')
  }
}

function parseDefinition(text: string): Definition {
  const definition = YAML.parse(text) as Definition
  if (definition.apiVersion !== 'appthrust.io/v1alpha1' || definition.kind !== 'ApplicationStackDefinition' || definition.metadata.name !== 'knowledge') {
    throw new Error('expected the knowledge ApplicationStackDefinition')
  }
  return definition
}

function databaseRequirement(image: string) {
  return { database: { image, minimumLogicalStorageBytes: 1073741824 } }
}

function declaration(definition: Definition, key: string): Record<string, unknown> {
  const raw = definition.metadata.annotations?.[key]
  if (raw === undefined) return {}
  const parsed = JSON.parse(raw)
  // These maps contain no spaces in keys or values. Reject duplicate keys
  // rather than silently choosing the last binding when re-serializing.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length ||
    JSON.stringify(parsed) !== raw.replace(/\s/g, '')) throw new Error(`invalid ${key} declaration`)
  return parsed
}

function readHistory(entry: Pick<CatalogEntry, 'definitionYAML' | 'versions'>) {
  const definition = parseDefinition(entry.definitionYAML)
  const web = declaration(definition, standaloneWebAI)
  const databases = declaration(definition, projectPostgreSQL)
  if (Object.keys(declaration(definition, sharedHTTP)).some(name => standaloneStream(name))) {
    throw new Error('standalone candidates cannot enroll in Shared HTTP')
  }
  const indexed = new Map(entry.versions.map(v => [v.name, v]))
  if (indexed.size !== entry.versions.length) throw new Error('duplicate catalog version')
  let candidates = 0
  for (const v of definition.spec.versions) {
    // The published index omits served; the signed document does not.
    const index = indexed.get(v.name)
    if (!index || index.stream !== v.stream || index.default !== v.default || index.minPlatformVersion !== v.minPlatformVersion ||
      (index.served !== undefined && index.served !== v.served) || !isDeepStrictEqual(index.images, v.images)) {
      throw new Error(`catalog and definition disagree for version ${v.name}`)
    }
    indexed.delete(v.name)
    const stream = standaloneStream(v.name)
    if (!stream) {
      if (v.stream.startsWith('candidate-0.4.0-ink.') || v.stream === standaloneStream(promotion.version)) throw new Error(`version ${v.name} occupies a reserved candidate stream`)
      continue
    }
    const image = v.images.web
    if (!image?.startsWith(`${imageRepository}@`) || Object.keys(v.images).length !== 1 ||
      v.default !== false || v.served !== true || v.stream !== stream ||
      web[v.name] !== image || !isDeepStrictEqual(databases[v.name], databaseRequirement(image))) {
      throw new Error(`missing or conflicting standalone enrollment for ${v.name}; cannot retrofit an existing version`)
    }
    validateRelease(v.name, image.slice(imageRepository.length + 1))
    candidates++
  }
  if (indexed.size) throw new Error('catalog versions missing from definition')
  if (web[promotion.version] && web[promotion.source] !== web[promotion.version]) {
    throw new Error('stable Knowledge must retain its accepted candidate')
  }
  if (Object.keys(web).length !== candidates || Object.keys(databases).length !== candidates) {
    throw new Error('standalone and PostgreSQL declarations must refer only to recorded candidates')
  }
  return { definition, web, databases }
}

export function renderEntry(template: string, version: string, digest: string, previous?: CatalogEntry, listing?: Listing): CatalogEntry {
  validateRelease(version, digest)
  if (previous && previous.slug !== 'knowledge') throw new Error('previous entry must have slug knowledge')
  const definition = parseDefinition(template)
  if ([standaloneWebAI, projectPostgreSQL, sharedHTTP].some(key => definition.metadata.annotations?.[key] !== undefined) ||
    definition.spec.versions.some(v => standaloneStream(v.name) || v.stream.startsWith('candidate-0.4.0-ink.'))) {
    throw new Error('standalone enrollment belongs to the publisher, not the catalog floor')
  }

  // Validate the stored pins before adding anything. A version name alone
  // must never create an enrollment on a retry or a later ordinary release.
  const history = previous && readHistory(previous)
  const annotations = history?.definition.metadata.annotations
  if (annotations) definition.metadata.annotations = { ...definition.metadata.annotations, ...annotations }
  const versions = new Map<string, CatalogVersion>()
  for (const floor of definition.spec.versions) {
    versions.set(floor.name, { ...floor, default: !history && floor.default })
  }
  for (const stored of history?.definition.spec.versions ?? []) {
    const floor = versions.get(stored.name)
    if (floor && !isDeepStrictEqual(floor.images, stored.images)) {
      throw new Error(`version ${stored.name} already has different immutable images`)
    }
    versions.set(stored.name, stored)
  }
  const image = `${imageRepository}@${digest}`
  if (version === promotion.version && history?.web[promotion.source] !== image) {
    throw new Error('the accepted Knowledge candidate is missing or has a different image')
  }
  const existing = versions.get(version)
  if (existing && (existing.images.web !== image || Object.keys(existing.images).length !== 1)) {
    throw new Error(`version ${version} already has different immutable images`)
  }
  if (!existing) {
    const stream = standaloneStream(version)
    if (stream) {
      const web = history?.web ?? {}
      const databases = history?.databases ?? {}
      web[version] = image
      databases[version] = databaseRequirement(image)
      definition.metadata.annotations = {
        ...definition.metadata.annotations,
        [standaloneWebAI]: JSON.stringify(web),
        [projectPostgreSQL]: JSON.stringify(databases),
      }
    } else {
      for (const prior of versions.values()) prior.default = false
    }
    versions.set(version, {
      name: version,
      images: { web: image },
      stream: stream ?? version.split('.').slice(0, 2).join('.'),
      served: true,
      default: !stream,
    })
  }
  definition.spec.versions = [...versions.values()]
  if (definition.spec.versions.filter(v => v.default).length !== 1) {
    throw new Error('catalog must retain exactly one default version')
  }
  if (listing) validateListing(listing)
  const carried = listing ?? previous?.listing
  return {
    slug: 'knowledge',
    definitionYAML: YAML.stringify(definition),
    versions: definition.spec.versions,
    updatePolicy: definition.spec.updatePolicy,
    display: { category: definition.spec.display.category, icon: definition.spec.display.iconRef?.name },
    ...(carried ? { listing: carried } : {}),
    publishedAt: previous?.publishedAt ?? null,
  }
}

/**
 * Replaces only the listing of the entry the catalog already records. Versions,
 * policy and display stay exactly as stored: a listing change never implies a
 * release. Requires a published entry; the first tag publish carries the
 * listing itself.
 */
export function renderListingUpdate(current: CatalogEntry, listing: Listing): CatalogEntry {
  if (current.slug !== 'knowledge') throw new Error('current entry must have slug knowledge')
  validateListing(listing)
  return { ...current, listing }
}

export function catalogContainsRelease(index: unknown, version: string, digest: string): boolean {
  if (!index || typeof index !== 'object' || !('schemaVersion' in index) || index.schemaVersion !== 1 ||
    !('entries' in index) || !Array.isArray(index.entries)) return false
  const entries = index.entries.filter(entry => entry?.slug === 'knowledge')
  const versions: CatalogVersion[] = entries[0]?.versions
  if (entries.length !== 1 || !Array.isArray(versions)) return false
  const matches = versions.filter(v => v?.name === version)
  const pin = matches[0]
  if (matches.length !== 1 || pin?.images?.web !== `${imageRepository}@${digest}` || Object.keys(pin.images).length !== 1) return false
  const stream = standaloneStream(version)
  return !stream || (pin.default === false && pin.stream === stream &&
    versions.filter(v => v?.default === true).length === 1)
}

async function command(args: string[], deadline: number): Promise<string> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('catalog publication deadline exceeded')
  const { stdout } = await exec(args[0]!, args.slice(1), { timeout: Math.min(30_000, remaining), maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

async function catalogLayer(digest: string, deadline: number): Promise<string> {
  const bytes = await command(['oras', 'blob', 'fetch', '--output', '-', `${catalogRepository}@${digest}`], deadline)
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) throw new Error('catalog layer digest mismatch')
  return bytes
}

async function publishedRelease(version: string, digest: string, deadline: number): Promise<boolean> {
  const manifestDigest = (await command(['oras', 'resolve', `${catalogRepository}:latest`], deadline)).trim()
  if (!digestPattern.test(manifestDigest)) throw new Error('catalog manifest has an invalid digest')
  const reference = `${catalogRepository}@${manifestDigest}`
  const manifest = JSON.parse(await command(['oras', 'manifest', 'fetch', reference], deadline))
  const layer = manifest.layers?.[0]
  if (manifest.artifactType !== 'application/vnd.appthrust.app-catalog.v1+json' ||
    layer?.mediaType !== 'application/json' || layer.annotations?.['org.opencontainers.image.title'] !== 'index.json' ||
    !digestPattern.test(layer.digest)) throw new Error('catalog artifact has an invalid index layer')
  const index = JSON.parse(await catalogLayer(layer.digest, deadline))
  if (!catalogContainsRelease(index, version, digest)) return false
  // The index pins the document but does not itself carry the enrollments.
  const knowledge = index.entries.find((entry: { slug: string }) => entry.slug === 'knowledge')
  if (knowledge.versions.some((v: CatalogVersion) => standaloneStream(v.name))) {
    const document = manifest.layers.find((item: { annotations?: Record<string, string> }) =>
      item.annotations?.['org.opencontainers.image.title'] === 'definitions/knowledge.yaml')
    if (document?.mediaType !== 'application/yaml' || !digestPattern.test(document.digest) ||
      document.digest !== knowledge.definition?.digest) throw new Error('catalog has no matching Knowledge definition layer')
    readHistory({ definitionYAML: await catalogLayer(document.digest, deadline), versions: knowledge.versions })
  }
  // latest may move before signing completes. Only a matching, trusted artifact
  // is publication proof; never treat the dispatch response as success.
  await command(['cosign', 'verify', '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com',
    '--certificate-identity', 'https://github.com/appthrust/cloud/.github/workflows/catalog-publish.yml@refs/heads/main', reference], deadline)
  console.log(`Published knowledge ${version} in signed catalog ${reference}`)
  return true
}

export interface CatalogPublication {
  id: string
  state: 'queued' | 'snapshot'
}

/**
 * The image digest the catalog already records for `version`, or null. A
 * re-run of the publish workflow (for example after a failed Cloud signing
 * dispatch) must reuse this image instead of building a new one: versions are
 * immutable, so a second build with a different digest is rejected.
 */
export async function recordedDigest(
  version: string,
  baseURL: string,
  token: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string | null> {
  const response = await fetcher(`${baseURL}/api/v1/catalog/entries`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  })
  if (response.status !== 200) throw new Error(`GET /catalog/entries failed (${response.status})`)
  const current = await response.json() as { data: CatalogEntry[] }
  if (!Array.isArray(current.data)) throw new Error('catalog entries response must contain data[]')
  const recorded = current.data.find(entry => entry.slug === 'knowledge')?.versions.find(entry => entry.name === version)
  if (!recorded) return null
  const image = recorded.images.web
  if (typeof image !== 'string' || !image.startsWith(`${imageRepository}@`) || Object.keys(recorded.images).length !== 1) {
    throw new Error(`version ${version} is recorded with an unexpected image set`)
  }
  const digest = image.slice(imageRepository.length + 1)
  if (!digestPattern.test(digest)) throw new Error(`version ${version} is recorded with an invalid digest`)
  return digest
}

interface CatalogClient {
  request(path: string, method: string, body?: unknown): Promise<Response>
  entryRequest(path: string, method: string, body?: unknown): Promise<unknown>
  currentEntry(): Promise<CatalogEntry | undefined>
  publish(): Promise<CatalogPublication>
}

function catalogClient(baseURL: string, token: string, fetcher: (url: string, init: RequestInit) => Promise<Response>): CatalogClient {
  async function request(path: string, method: string, body?: unknown): Promise<Response> {
    return fetcher(`${baseURL}/api/v1/catalog/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    })
  }
  async function entryRequest(path: string, method: string, body?: unknown): Promise<unknown> {
    const response = await request(path, method, body)
    if (response.status !== 200) throw new Error(`${method} /catalog/${path} failed (${response.status})`)
    return response.json()
  }
  return {
    request,
    entryRequest,
    async currentEntry() {
      const current = await entryRequest('entries', 'GET') as { data: CatalogEntry[] }
      if (!Array.isArray(current.data)) throw new Error('catalog entries response must contain data[]')
      return current.data.find(entry => entry.slug === 'knowledge')
    },
    async publish() {
      const response = await request('publish', 'POST')
      if (response.status !== 200 && response.status !== 202) throw new Error(`POST /catalog/publish failed (${response.status})`)
      const publication = await response.json() as CatalogPublication
      if (typeof publication.id !== 'string' || !publication.id || /[\r\n]/.test(publication.id) ||
        !(response.status === 202 && publication.state === 'queued' || response.status === 200 && publication.state === 'snapshot')) {
        throw new Error('catalog publish response must contain a queued (202) or snapshot (200) snapshot id')
      }
      return publication
    },
  }
}

export async function submitEntry(
  template: string,
  version: string,
  digest: string,
  baseURL: string,
  token: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
  listing?: { listing: Listing; media: MediaBlob[] },
): Promise<CatalogPublication> {
  validateRelease(version, digest)
  const client = catalogClient(baseURL, token, fetcher)
  const previous = await client.currentEntry()
  const entry = renderEntry(template, version, digest, previous, listing?.listing)
  if (listing) await uploadMedia(listing.media, baseURL, token, fetcher)
  await client.entryRequest('entries/knowledge', 'PUT', entry)
  return client.publish()
}

/** Uploads screenshots, replaces the stored entry's listing, and requests a publication. */
export async function submitListing(
  source: { listing: Listing; media: MediaBlob[] },
  baseURL: string,
  token: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<CatalogPublication> {
  const client = catalogClient(baseURL, token, fetcher)
  const current = await client.currentEntry()
  if (!current) throw new Error('catalog has no knowledge entry yet; publish a release tag first')
  await uploadMedia(source.media, baseURL, token, fetcher)
  await client.entryRequest('entries/knowledge', 'PUT', renderListingUpdate(current, source.listing))
  return client.publish()
}

async function optionalListing(): Promise<{ listing: Listing; media: MediaBlob[] } | undefined> {
  const catalogDir = new URL('../catalog/', import.meta.url)
  if (!(await Bun.file(new URL('listing.yaml', catalogDir)).exists())) return undefined
  return loadListing(catalogDir)
}

async function main(): Promise<void> {
  const [subcommand, ...args] = Bun.argv.slice(2)
  const { values } = parseArgs({ args, options: { version: { type: 'string' }, digest: { type: 'string' } }, strict: true })
  if (subcommand === 'validate-version' || subcommand === 'recorded') {
    if (!values.version || values.digest !== undefined) throw new Error(`usage: bun hack/publish-entry.ts ${subcommand} --version <semver>`)
    validateVersion(values.version)
    if (subcommand === 'validate-version') {
      if (values.version === promotion.version && process.env.GITHUB_OUTPUT) {
        await appendFile(process.env.GITHUB_OUTPUT, `source=${promotion.source}\naccepted=${promotion.digest}\n`)
      }
      return
    }
    const token = process.env.CLOUD_CATALOG_ADMIN_TOKEN
    if (!token) throw new Error('CLOUD_CATALOG_ADMIN_TOKEN is required')
    const baseURL = (process.env.CLOUD_API_URL ?? 'https://api.appthrust.com').replace(/\/$/, '')
    const digest = await recordedDigest(values.version, baseURL, token)
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `digest=${digest ?? ''}\n`)
    console.log(digest ? `Catalog already records ${values.version} as ${digest}` : `Catalog has no image for ${values.version}`)
    return
  }
  if (subcommand === 'validate-listing') {
    const source = await optionalListing()
    if (!source) throw new Error('catalog/listing.yaml not found')
    console.log(`Listing valid: ${Object.keys(source.listing.locales).join(',')} locales, ${source.listing.highlights?.length ?? 0} highlights, ${source.media.length} screenshots (${source.media.reduce((sum, media) => sum + media.size, 0)} bytes)`)
    return
  }
  if (subcommand === 'listing') {
    if (values.version || values.digest) throw new Error('usage: bun hack/publish-entry.ts listing')
    const token = process.env.CLOUD_CATALOG_ADMIN_TOKEN
    if (!token) throw new Error('CLOUD_CATALOG_ADMIN_TOKEN is required')
    const baseURL = (process.env.CLOUD_API_URL ?? 'https://api.appthrust.com').replace(/\/$/, '')
    const source = await optionalListing()
    if (!source) throw new Error('catalog/listing.yaml not found')
    const publication = await submitListing(source, baseURL, token)
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `snapshot_id=${publication.id}\nstate=${publication.state}\n`)
    }
    console.log(`Catalog snapshot ${publication.id}: ${publication.state}`)
    return
  }
  if ((subcommand !== 'submit' && subcommand !== 'await') || !values.version || !values.digest) {
    throw new Error('usage: bun hack/publish-entry.ts <submit|await|recorded|validate-version|listing|validate-listing> --version <semver> [--digest <sha256:hex>]')
  }
  validateRelease(values.version, values.digest)
  if (subcommand === 'submit') {
    const token = process.env.CLOUD_CATALOG_ADMIN_TOKEN
    if (!token) throw new Error('CLOUD_CATALOG_ADMIN_TOKEN is required')
    const baseURL = (process.env.CLOUD_API_URL ?? 'https://api.appthrust.com').replace(/\/$/, '')
    const template = await Bun.file(new URL('../catalog/entry.yaml', import.meta.url)).text()
    const publication = await submitEntry(template, values.version, values.digest, baseURL, token, fetch, await optionalListing())
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, `snapshot_id=${publication.id}\nstate=${publication.state}\n`)
    }
    console.log(`Catalog snapshot ${publication.id}: ${publication.state}`)
    return
  }
  const deadline = Date.now() + 10 * 60_000
  while (Date.now() < deadline) {
    try {
      if (await publishedRelease(values.version, values.digest, deadline)) return
      console.log('Catalog does not yet contain the released version and image digest')
    } catch (error) {
      console.error(`Catalog not yet verified: ${error instanceof Error ? error.message : String(error)}`)
    }
    await Bun.sleep(Math.min(15_000, Math.max(0, deadline - Date.now())))
  }
  throw new Error(`catalog did not publish the signed knowledge ${values.version} image within 10 minutes`)
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
