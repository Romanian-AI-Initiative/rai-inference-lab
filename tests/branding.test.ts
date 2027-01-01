import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { en } from '../src/i18n/en.ts'
import { ro } from '../src/i18n/ro.ts'

function readProjectFile(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), 'utf8')
}

test('public branding, attribution and licence metadata are consistent', () => {
  const indexHtml = readProjectFile('index.html')
  assert.match(indexHtml, /<html lang="ro">/)
  assert.match(indexHtml, /<title>RAI Inference Lab — Interfață locală pentru IA<\/title>/)
  assert.ok(indexHtml.includes(ro.common.description))
  assert.match(ro.common.description, /Inițiativei Române de IA/)
  assert.match(en.common.description, /contributed to the Romanian AI Initiative/)
  for (const text of [
    indexHtml,
    en.common.description,
    ro.common.description,
    en.common.brand,
    ro.common.brand,
    en.common.concept,
    ro.common.concept,
  ]) {
    assert.doesNotMatch(text, /\bG[5-9]\b/i)
  }

  const sidebar = readProjectFile('src/components/Sidebar.tsx')
  assert.ok(sidebar.includes('{t.common.brand}'))
  assert.ok(sidebar.includes('<strong>{t.common.concept}</strong> — {t.common.disclaimer}'))
  assert.equal(en.common.brand, 'Research workspace')
  assert.equal(ro.common.brand, 'Spațiu de cercetare')
  assert.equal(
    `${en.common.concept} — ${en.common.disclaimer}`,
    'An independent contribution to the Romanian AI Initiative — not an official release.',
  )
  assert.equal(
    `${ro.common.concept} — ${ro.common.disclaimer}`,
    'O contribuție independentă la Inițiativa Română de IA — nu este o versiune oficială.',
  )
  assert.match(sidebar, /RAI Inference Lab/)

  const readme = readProjectFile('README.md')
  assert.match(readme, /^# RAI Inference Lab/m)
  assert.ok(
    readme.includes(
      'Originally created by Andrei Cosma as an independent contribution to the Romanian AI Initiative (RAI).',
    ),
  )
  assert.match(readme, /MIT/)
  assert.doesNotMatch(readme, /\bG[5-9]\b|docs\/reports/)

  for (const docPath of [
    'CONTRIBUTING.md',
    'SECURITY.md',
    'ARCHITECTURE.md',
    'LIMITATIONS.md',
    'THIRD-PARTY-NOTICES.md',
    '.env.example',
    'LICENSE',
  ]) {
    assert.ok(existsSync(fileURLToPath(new URL(`../${docPath}`, import.meta.url))), `${docPath} should exist`)
  }
  assert.equal(
    existsSync(fileURLToPath(new URL('../docs', import.meta.url))),
    false,
    'internal docs directory must not be published',
  )

  const licence = readProjectFile('LICENSE')
  assert.match(licence, /^MIT License\r?\n\r?\nCopyright \(c\) 2026 Andrei Cosma\r?\n/)
  assert.ok(licence.includes('Permission is hereby granted, free of charge'))

  const pkg = JSON.parse(readProjectFile('package.json')) as Record<string, unknown>
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.private, true)
  assert.equal(pkg.author, 'Andrei Cosma')
})

test('preview terminology and status labels stay accurate outside a local deployment', () => {
  assert.equal(ro.chat.preview, 'Versiune de previzualizare')
  assert.equal(en.chat.preview, 'Preview version')
  for (const text of [
    ro.chat.preview,
    en.chat.preview,
    ro.chat.introOffline,
    en.chat.introOffline,
    ro.common.description,
    en.common.description,
  ]) {
    assert.doesNotMatch(text, /\blocal\b|\blocale\b/i)
  }
  assert.equal(ro.common.inferenceOn, 'Inferență activată')
  assert.equal(en.common.inferenceOn, 'Inference enabled')
  assert.equal(ro.common.inferenceOff, 'Inferență dezactivată')
  assert.equal(en.common.inferenceOff, 'Inference disabled')
  assert.equal(ro.common.providerConnected, 'Furnizor conectat')
  assert.equal(en.common.providerConnected, 'Provider connected')
  assert.equal(ro.common.providerDisconnected, 'Furnizor deconectat')
  assert.equal(en.common.providerDisconnected, 'Provider disconnected')
  assert.match(ro.models.disabledNotice, /Inferența este dezactivată/)
  assert.match(en.models.disabledNotice, /Inference is disabled/)
})
