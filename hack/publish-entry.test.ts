import { describe, expect, mock, test } from 'bun:test'
import { YAML } from 'bun'
import { catalogContainsRelease, renderEntry, submitEntry, validateVersion, type CatalogEntry } from './publish-entry'

const template = await Bun.file(new URL('../catalog/entry.yaml', import.meta.url)).text()
const digest = `sha256:${'a'.repeat(64)}`
const nextDigest = `sha256:${'b'.repeat(64)}`

describe('renderEntry', () => {
  test('keeps the seed floor and appends the public app image with the only default', () => {
    const entry = renderEntry(template, '0.2.0', digest)
    expect(entry.slug).toBe('knowledge')
    expect(entry.display).toEqual({ category: 'assist', icon: 'knowledge' })
    expect(entry.updatePolicy).toEqual({ default: 'pinned', allowed: ['pinned', 'follow'] })
    expect(entry.publishedAt).toBeNull()
    expect(entry.versions).toHaveLength(2)
    expect(entry.versions[0]).toMatchObject({ name: '0.1.0', stream: '0.1', default: false, served: true })
    expect(entry.versions[0]!.images.web).toStartWith('ghcr.io/appthrust/platform/knowledge@sha256:')
    expect(entry.versions[1]).toEqual({ name: '0.2.0', images: { web: `ghcr.io/appthrust/knowledge@${digest}` }, stream: '0.2', default: true, served: true })
    const definition = YAML.parse(entry.definitionYAML) as { spec: { versions: unknown; components: unknown[]; releaseIdentityEnvPrefix: string } }
    expect(definition.spec.versions).toEqual(entry.versions)
    expect(definition.spec.components).toHaveLength(2)
    expect(definition.spec.releaseIdentityEnvPrefix).toBe('KNOWLEDGE')
    const floor = YAML.parse(template) as typeof definition
    expect(definition.spec).toEqual({ ...floor.spec, versions: entry.versions })
  })

  test('merges persisted history on subsequent tags without mutating it', () => {
    const previous = renderEntry(template, '0.2.0', digest)
    previous.publishedAt = '2026-11-06T00:00:00Z'
    const entry = renderEntry(template, '0.2.1', nextDigest, previous)
    expect(entry.versions.map(version => version.name)).toEqual(['0.1.0', '0.2.0', '0.2.1'])
    expect(entry.versions.filter(version => version.default).map(version => version.name)).toEqual(['0.2.1'])
    expect(entry.versions.every(version => version.served)).toBe(true)
    expect(entry.versions[1]!.images.web).toBe(`ghcr.io/appthrust/knowledge@${digest}`)
    expect(entry.publishedAt).toBe(previous.publishedAt)
    expect(previous.versions[1]!.default).toBe(true)
  })

  test('repeating an immutable release does not duplicate it', () => {
    const previous = renderEntry(template, '0.2.0', digest)
    expect(renderEntry(template, '0.2.0', digest, previous)).toEqual(previous)
  })

  test('refuses to replace the floor or an existing image digest', () => {
    expect(() => renderEntry(template, '0.1.0', digest)).toThrow('version 0.1.0 already has different immutable images')
    const previous = renderEntry(template, '0.2.0', digest)
    expect(() => renderEntry(template, '0.2.0', nextDigest, previous)).toThrow('version 0.2.0 already has different immutable images')
  })

  test('rejects malformed release coordinates before publication', () => {
    for (const version of ['v0.2.0', '0.2', '01.2.3', '0.2.0+build', '0.2.0-01']) {
      expect(() => renderEntry(template, version, digest)).toThrow('version must be SemVer')
    }
    for (const invalid of ['latest', `sha256:${'0'.repeat(64)}`, `sha256:${'G'.repeat(64)}`]) {
      expect(() => renderEntry(template, '0.2.0', invalid)).toThrow('digest must be a non-placeholder')
    }
  })
})

describe('standalone Knowledge candidates', () => {
  const first = '0.4.0-ink.1'
  const second = '0.4.0-ink.2'
  const web = 'platform.appthrust.io/standalone-web-ai-v1'
  const postgres = 'platform.appthrust.io/project-postgresql-v1'
  const image = `ghcr.io/appthrust/knowledge@${digest}`
  const nextImage = `ghcr.io/appthrust/knowledge@${nextDigest}`

  function document(entry: CatalogEntry) {
    return YAML.parse(entry.definitionYAML) as {
      metadata: { annotations: Record<string, string> }
      spec: { versions: CatalogEntry['versions'] }
    }
  }

  test('opts in a served pin without changing the seed default or the shared definition', () => {
    const entry = renderEntry(template, first, digest)
    const floor = YAML.parse(template) as { spec: { versions: CatalogEntry['versions'] } }
    expect(entry.versions).toEqual([...floor.spec.versions, {
      name: first, images: { web: image }, stream: `candidate-${first}`, default: false, served: true,
    }])
    const definition = document(entry)
    expect(definition.spec).toEqual({ ...floor.spec, versions: entry.versions })
    expect(definition.metadata.annotations).toEqual({
      [web]: JSON.stringify({ [first]: image }),
      [postgres]: JSON.stringify({ [first]: { database: { image, minimumLogicalStorageBytes: 1073741824 } } }),
    })
    expect(renderEntry(template, first, digest, entry)).toEqual(entry)
    expect(() => renderEntry(template, first, nextDigest, entry)).toThrow('different immutable images')
  })

  test('preserves the stored default, both pins, and their streams across tags and replays', () => {
    const ordinary = renderEntry(template, '0.3.0', `sha256:${'c'.repeat(64)}`)
    const one = renderEntry(template, first, digest, ordinary)
    // The published index carries no served field. The document remains authoritative for it.
    const indexed = one.versions.map(({ served, ...version }) => version)
    const two = renderEntry(template, second, nextDigest, { ...one, versions: indexed })
    expect(two.versions.filter(v => v.default).map(v => v.name)).toEqual(['0.3.0'])
    expect(two.versions.slice(-2).map(v => v.stream)).toEqual([`candidate-${first}`, `candidate-${second}`])
    const annotations = document(two).metadata.annotations
    expect(JSON.parse(annotations[web]!)).toEqual({ [first]: image, [second]: nextImage })
    expect(JSON.parse(annotations[postgres]!)).toEqual({
      [first]: { database: { image, minimumLogicalStorageBytes: 1073741824 } },
      [second]: { database: { image: nextImage, minimumLogicalStorageBytes: 1073741824 } },
    })
    const later = renderEntry(template, '0.3.1', `sha256:${'d'.repeat(64)}`, two)
    expect(later.versions.filter(v => v.default).map(v => v.name)).toEqual(['0.3.1'])
    expect(later.versions.slice(2, 4)).toEqual(two.versions.slice(2))
    expect(document(later).metadata.annotations).toEqual(annotations)
    expect(document(later).spec.versions).toEqual(later.versions)
    expect(renderEntry(template, first, digest, later)).toEqual(later)
    expect(renderEntry(template, '0.3.0', `sha256:${'c'.repeat(64)}`, later)).toEqual(later)
  })

  test('promotes only the accepted digest, without changing the default or the original candidate', () => {
    const accepted = 'sha256:665d45cf3b00d2e21fc344489a5200d87ca3670b1616de1b3c9eebd2ba09abfe'
    const old = renderEntry(template, '0.3.5', nextDigest)
    const prior = renderEntry(template, first, accepted, old)
    const stable = renderEntry(template, '0.4.0', accepted, prior)
    expect(stable.versions.slice(0, -1)).toEqual(prior.versions)
    expect(stable.versions.at(-1)).toEqual({ name: '0.4.0', stream: 'pinned-0.4.0', default: false, served: true, images: prior.versions.at(-1)!.images })
    for (const key of [web, postgres]) {
      const map = JSON.parse(document(stable).metadata.annotations[key]!)
      expect(map['0.4.0']).toEqual(map[first])
    }
    expect(renderEntry(template, '0.4.0', accepted, stable)).toEqual(stable)
    expect(() => renderEntry(template, '0.4.0', digest, prior)).toThrow('stable publication is blocked')
    expect(() => renderEntry(template, '0.4.0', accepted, old)).toThrow('accepted Knowledge candidate')
    expect(() => renderEntry(template, '0.4.0', accepted, renderEntry(template, first, digest, old))).toThrow('accepted Knowledge candidate')
  })

  test('blocks unapproved stable versions and mistyped opt-ins even after a recorded candidate', () => {
    const stored = renderEntry(template, first, digest)
    for (const version of ['0.4.1', '0.4.0-rc.1', '0.4.0-ink', '0.4.0-ink.0', '0.4.0-ink.1.extra', '0.4.1-ink.1', '0.5.0-ink.1']) {
      expect(() => validateVersion(version)).toThrow('stable publication is blocked')
      expect(() => renderEntry(template, version, digest, stored)).toThrow('stable publication is blocked')
    }
  })

  test('never retrofits a version or rewrites conflicting signed history for another release', () => {
    const stored = renderEntry(template, first, digest)
    const definition = document(stored)
    const pins = definition.metadata.annotations
    const conflicts: Record<string, string>[] = [
      {},
      { [web]: pins[web]! },
      { ...pins, [web]: JSON.stringify({ [first]: nextImage }) },
      { ...pins, [postgres]: JSON.stringify({ [first]: { database: { image, minimumLogicalStorageBytes: 1 } } }) },
      { ...pins, [web]: JSON.stringify({ [first]: image, [second]: nextImage }) },
      { ...pins, [web]: `{"${first}":"${nextImage}","${first}":"${image}"}` },
      { ...pins, 'platform.appthrust.io/shared-http-v1': JSON.stringify({ [first]: { web: { image, mode: 'client', background: 'none' } } }) },
    ]
    for (const annotations of conflicts) {
      definition.metadata.annotations = annotations
      const conflicting = { ...stored, definitionYAML: YAML.stringify(definition) }
      const reason = /cannot retrofit|recorded candidates|invalid platform\.appthrust\.io|Shared HTTP/
      expect(() => renderEntry(template, first, digest, conflicting)).toThrow(reason)
      expect(() => renderEntry(template, '0.3.1', nextDigest, conflicting)).toThrow(reason)
    }
    expect(() => renderEntry(stored.definitionYAML, second, nextDigest)).toThrow('catalog floor')
  })

  test('fails closed on disagreements, missing defaults and occupied streams', () => {
    const stored = renderEntry(template, '0.3.0', digest)
    const definition = document(stored)
    const current = definition.spec.versions[1]!
    current.default = false
    expect(() => renderEntry(template, first, nextDigest, { ...stored, definitionYAML: YAML.stringify(definition) }))
      .toThrow('catalog and definition disagree')
    const update = () => renderEntry(template, first, nextDigest, {
      ...stored, versions: definition.spec.versions, definitionYAML: YAML.stringify(definition),
    })
    expect(update).toThrow('exactly one default')
    current.default = true
    current.stream = `candidate-${first}`
    expect(update).toThrow('reserved candidate stream')
  })

  test('readback cannot mistake an ordinary or promoted image for a candidate', () => {
    const entry = renderEntry(template, first, digest)
    const index = { schemaVersion: 1, entries: [entry] }
    expect(catalogContainsRelease(index, first, digest)).toBe(true)
    entry.versions[0]!.default = false
    expect(catalogContainsRelease(index, first, digest)).toBe(false)
    entry.versions[1]!.default = true
    expect(catalogContainsRelease(index, first, digest)).toBe(false)
    entry.versions[0]!.default = true
    entry.versions[1]!.default = false
    entry.versions[1]!.stream = '0.4'
    expect(catalogContainsRelease(index, first, digest)).toBe(false)
  })
})

test('catalog readback requires the exact slug, version and image digest', () => {
  const entry = renderEntry(template, '0.2.0', digest)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.2.0', digest)).toBe(true)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.2.0', nextDigest)).toBe(false)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [entry] }, '0.2.1', digest)).toBe(false)
  expect(catalogContainsRelease({ schemaVersion: 1, entries: [{ ...entry, slug: 'contacts' }] }, '0.2.0', digest)).toBe(false)
  expect(catalogContainsRelease({ entries: [entry] }, '0.2.0', digest)).toBe(false)
})

describe('submitEntry', () => {
  test('does not contact Cloud for a blocked stable tag or write after a conflicting candidate read', async () => {
    const candidate = '0.4.0-ink.1'
    const prior = renderEntry(template, candidate, digest)
    const fetcher = mock(async (_url: string, init: RequestInit) => {
      expect(init.method).toBe('GET')
      return Response.json({ data: [prior] })
    })
    await expect(submitEntry(template, '0.4.0', digest, 'https://catalog.example', 'test', fetcher))
      .rejects.toThrow('stable publication is blocked')
    expect(fetcher).not.toHaveBeenCalled()
    await expect(submitEntry(template, candidate, nextDigest, 'https://catalog.example', 'test', fetcher))
      .rejects.toThrow('different immutable images')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  for (const [status, state] of [[202, 'queued'], [200, 'snapshot']] as const) {
    test(`returns the ${state} snapshot without polling when publication returns ${status}`, async () => {
      const fetcher = mock(async (url: string, init: RequestInit) => {
        expect(init.headers).toEqual({ authorization: 'Bearer admin-token', 'content-type': 'application/json' })
        if (url.endsWith('/entries')) {
          expect(init.method).toBe('GET')
          return Response.json({ data: [] })
        }
        if (url.endsWith('/entries/knowledge')) {
          expect(init.method).toBe('PUT')
          expect(JSON.parse(init.body as string)).toEqual(renderEntry(template, '0.2.0', digest))
          return Response.json({})
        }
        expect(url).toBe('https://catalog.example/api/v1/catalog/publish')
        expect(init.method).toBe('POST')
        return Response.json({ id: 'immutable-snapshot', state }, { status })
      })
      expect(await submitEntry(template, '0.2.0', digest, 'https://catalog.example', 'admin-token', fetcher))
        .toEqual({ id: 'immutable-snapshot', state })
      expect(fetcher).toHaveBeenCalledTimes(3)
    })
  }

  for (const [status, publication] of [
    [200, { id: 'snapshot', state: 'queued' }],
    [202, { id: 'snapshot', state: 'snapshot' }],
    [200, { state: 'snapshot' }],
    [200, { id: 'snapshot\nstate=queued', state: 'snapshot' }],
    [202, { id: 'snapshot', state: 'complete' }],
    [500, { error: 'dispatch failed' }],
  ] as const) {
    test(`rejects invalid publication response ${status} ${JSON.stringify(publication)}`, async () => {
      const fetcher = mock(async (url: string) => {
        if (url.endsWith('/entries')) return Response.json({ data: [] })
        if (url.endsWith('/entries/knowledge')) return Response.json({})
        return Response.json(publication, { status })
      })
      await expect(submitEntry(template, '0.2.0', digest, 'https://catalog.example', 'admin-token', fetcher))
        .rejects.toThrow(status === 500 ? 'POST /catalog/publish failed (500)' : 'catalog publish response must contain')
      expect(fetcher).toHaveBeenCalledTimes(3)
    })
  }
})
